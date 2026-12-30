// Murmur contributors modified this file on 2026-12-30. The engine notices describe the changes.
//! Live recognition: the logic of the web demo's worker (asr/tinyzipf/web/demo_template.html).
//!
//! One streaming pass (320 ms chunks) over all the audio gives the live text; the "open" region (after the last
//! frozen sentence) is re-decoded with full context at every short pause and every 0.32 s of new audio (less often on a
//! slow device), with left context before it. Speech / silence: Silero VAD. A sentence ends when the model's
//! end-of-turn head says the speaker has finished (read at 0.24 s of silence, from a second pass over the turn; a "no"
//! again at 0.48 s), after 3 s of silence anyway, or when the re-decode writes . ? ! and the next sentence has already
//! started; `finish` freezes everything (the last sentence's end: see `close_last`). Language: one fixed, or with
//! several allowed each re-decode runs in each of them and keeps the one the model is surest of (the stream follows).

use alloc::format;
use alloc::string::String;
use alloc::vec;
use alloc::vec::Vec;

use crate::model::Token;

#[cfg(not(feature = "std"))]
use crate::compat::F64Ext;
use crate::text::{W, balance_quotes, cap, end_mark, is_end, norm, show_quotes, spans, trim_trail, units, words};
use crate::vad::{CHUNK, VadState};
use crate::{Event, Models, Options, Word, allowed};

pub(crate) const SR: i64 = 16000;
/// 40 ms frames: the unit of all cuts and of the VAD flags.
pub(crate) const FR: i64 = 640;
// The challenger replays the provisional three seconds plus encoder context.
// A whole number of 320 ms chunks preserves the 40 ms token clock.
const REPLAY: i64 = 12 * 8 * FR;

fn confidence(ts: &[Token]) -> f32 {
    if ts.is_empty() { return f32::NEG_INFINITY; }
    ts.iter().map(|t| t.logp).sum::<f32>() / ts.len() as f32
}

// Silence cannot change the comparison. Both streams use the same two
// seconds of token history, measured from the newest emitted token.
fn live_scores(a: &[Token], b: &[Token]) -> (f32, f32) {
    let latest = a.last().into_iter().chain(b.last()).map(|t| t.frame).max().unwrap_or(0);
    let first = latest.saturating_sub((2 * SR / FR) as u32);
    let score = |ts: &[Token]| confidence(&ts[ts.partition_point(|t| t.frame < first)..]);
    (score(a), score(b))
}

// A returning stream can replace only the part it heard. When it first
// speaks after a pause, earlier words outside the provisional span stay too.
fn align_replay(live: &[Token], replay: &mut Vec<Token>, pieces: &[String], base: u32, now: i64) {
    let Some(first) = live.first() else { return };
    let starts_word = |t: &Token| pieces.get(t.id as usize).is_some_and(|p| p.starts_with('▁'));
    let old = ((now - 3 * SR).max(0) / FR) as u32;
    let boundary = base.max(replay.first().map_or(old, |t| old.min(t.frame)));
    let mut keep = live.partition_point(|t| t.frame < boundary);
    // A word that straddles the boundary belongs to its original decoder.
    if keep > 0 {
        while keep < live.len() && !starts_word(&live[keep]) { keep += 1; }
    }
    let from = if keep == 0 { first.frame } else { live[keep - 1].frame + 1 };
    let skip = replay.iter().position(|t| t.frame >= from && starts_word(t)).unwrap_or(replay.len());
    replay.splice(..skip, live[..keep].iter().copied());
}

#[derive(Default)]
struct AutoGate {
    wins: u8,
    locked_at: Option<i64>,
}

impl AutoGate {
    fn compare(&mut self, pos: i64, tokens: usize, best: f32, other: f32, swapped: bool) {
        if swapped || tokens < 6 || best < -0.5 || best - other < 0.06 {
            self.wins = 0;
        } else {
            self.wins += 1;
            if self.wins >= 3 && pos >= 2 * SR {
                self.locked_at = Some(pos);
                self.wins = 0;
            }
        }
    }

    fn reopen(&mut self, pos: i64, tokens: &[Token]) -> bool {
        let Some(since) = self.locked_at else { return false };
        let recent = &tokens[tokens.len().saturating_sub(5)..];
        let last = recent.last().map_or(since, |t| i64::from(t.frame) * FR);
        let uncertain = recent.len() >= 3 && confidence(recent) < -0.55;
        if uncertain || pos - last > 3 * SR / 2 || pos - since >= 6 * SR {
            self.locked_at = None;
            return true;
        }
        false
    }
}

/// Left context of every re-decode.
const CTX: i64 = 4 * SR;
/// Frames of quiet that count as a pause (0.32 s).
const PAUSE: i64 = 8;
/// Silence the end-of-turn head is asked after (0.24 s).
pub(crate) const PAD: i64 = 6;
/// Re-decode at least this often (0.32 s) while there is new audio: the stream's words are often corrected by the
/// re-decode, so this is how soon the right word shows. A slow device re-decodes less often: the gap after each one is
/// twice its time (at most ~1/3 of real time).
const REFRESH: i64 = 5120;
/// Audio a re-decode must have heard after a sentence end it writes before that sentence is frozen (s).
const SURE: f64 = 1.5;
/// Re-decoded length that forces a cut at the longest pause.
pub(crate) const CAP: i64 = 20 * SR;
/// Silence after the audio of a full pass (the model writes the last word only once it has heard some).
pub(crate) const TAIL: usize = 12800;

pub struct Session<'m> {
    m: &'m Models,
    opt: Options,
    #[cfg(all(feature = "std", not(target_arch = "wasm32")))]
    t_start: std::time::Instant,
    langs: Vec<usize>, // places among the model's languages
    lang: usize,
    stream: crate::model::Stream<'m>,
    alternate: Option<(usize, crate::model::Stream<'m>, Vec<Token>, u32)>,
    stream_frame: u32,
    replay_pos: Option<i64>,
    gate: AutoGate,
    h0: i64,
    stoks: Vec<Token>,
    pending: Vec<f32>, // input not making a whole frame yet
    aud: Vec<f32>,     // kept audio, whole frames
    vf: Vec<bool>,     // their voiced flags
    last_end: f64,     // end of the last committed word (s)
    aud0: i64,         // sample of aud[0]
    pos: i64,          // samples received (whole frames)
    open0: i64,
    open: Vec<W>,
    full_at: i64,
    full_dirty: bool,
    quiet: i64,
    vbuf: Vec<f32>,
    vst: VadState,
    v_on: bool,
    spoke: bool,
    eou: bool,
    turn0: i64,
    gap: f64,
    ctx_len: i64,
    ended: bool,
    ntok: usize,
    dec_len: i64,
    last_shown: String,
    finished: bool,
    ev: Vec<Event>,
    unfinished: bool, // in a pause the end-of-turn head says the speaker goes on after
    pub(crate) lab_ms: i32,
    skip_stream: bool, // second-pass only (enabled dynamically when falling behind)
    stream_secs: f64,  // cumulative wall time spent in stream.accept()
    stream_aud: i64,   // cumulative samples passed to stream.accept()
    open_ends: Vec<(f64, String)>, // sentence ends the last re-decode wrote (end s, word)
    prev_ends: Vec<(f64, String)>, // and the one before it
    last_frozen: Vec<(f64, String)>, // last few frozen words (end s, norm) to dedup late stream tail after freeze
    committed: Vec<Vec<Word>>, // kept only when tinypar is set, to format with full context at finish()
}

impl<'m> Session<'m> {
    /// `langs`: the codes of the languages to recognize in (empty: all of the model's). One fixes the language; with
    /// several the recognizer picks among them at every re-decode (that many full-context passes each time).
    pub fn new(m: &'m Models, langs: &[&str], opt: Options) -> Session<'m> {
        let langs = allowed(m, langs);
        let lang = m.asr.lang_index(&opt.start_lang).filter(|l| langs.contains(l)).unwrap_or(langs[0]);
        Session {
            m,
            #[cfg(all(feature = "std", not(target_arch = "wasm32")))]
            t_start: std::time::Instant::now(),
            opt,
            langs,
            lang,
            stream: m.asr.stream(lang),
            alternate: None,
            stream_frame: 0,
            replay_pos: None,
            gate: AutoGate::default(),
            h0: 0,
            stoks: Vec::new(),
            pending: Vec::new(),
            aud: Vec::new(),
            vf: Vec::new(),
            last_end: 0.0,
            aud0: 0,
            pos: 0,
            open0: 0,
            open: Vec::new(),
            full_at: 0,
            full_dirty: false,
            quiet: 0,
            vbuf: Vec::new(),
            vst: VadState::new(),
            v_on: false,
            spoke: false,
            eou: false,
            turn0: 0,
            gap: 0.0,
            ctx_len: 0,
            ended: true,
            ntok: 0,
            dec_len: 0,
            last_shown: String::new(),
            finished: false,
            ev: Vec::new(),
            unfinished: false,
            lab_ms: -1,
            skip_stream: false,
            stream_secs: 0.0,
            stream_aud: 0,
            open_ends: Vec::new(),
            prev_ends: Vec::new(),
            last_frozen: Vec::new(),
            committed: Vec::new(),
        }
    }

    /// The current language's code (after `finish`: the one the session ended with).
    pub fn lang(&self) -> &str {
        self.m.code(self.lang)
    }

    /// Feed 16 kHz audio (any length); returns what changed.
    pub fn push(&mut self, x: &[f32]) -> Vec<Event> {
        let m = self.m;
        m.with_threads(|| self.push_here(x))
    }

    fn push_here(&mut self, x: &[f32]) -> Vec<Event> {
        if self.finished {
            return Vec::new();
        }
        self.pending.extend_from_slice(x);
        let n = self.pending.len() / FR as usize * FR as usize;
        let frames: Vec<f32> = self.pending.drain(..n).collect();
        for f in frames.chunks_exact(FR as usize) {
            self.frame(f);
        }
        core::mem::take(&mut self.ev)
    }

    /// End of audio: everything is frozen (the last `Commit`), then nothing more happens.
    pub fn finish(&mut self) -> Vec<Event> {
        let m = self.m;
        m.with_threads(|| self.finish_here())
    }

    fn finish_here(&mut self) -> Vec<Event> {
        if self.finished {
            return Vec::new();
        }
        if !self.pending.is_empty() {
            let rest = core::mem::take(&mut self.pending);
            self.frame(&rest);
        }
        self.finished = true;
        // Dictation lab: flush the streaming decoder without a second pass.
        if self.lab_ms == 0 {
            self.live(None);
            return core::mem::take(&mut self.ev);
        }
        if !self.skip_stream {
            self.stream.finish();
        }
        self.redecode(true);
        self.close_last();
        self.commit(true);
        self.stoks.clear();
        self.display();
        if let Some(ref para) = self.m.para {
            let pieces = core::mem::take(&mut self.committed);
            let total_chars: usize = pieces.iter().map(|ws| crate::tinypar::ParaState::split_texts(ws).iter().map(|s| s.chars().count()).sum::<usize>()).sum();
            if pieces.len() >= 2 && total_chars >= crate::tinypar::MIN_PARA_CHARS {
                let formatted = para.format_all(pieces, self.m.code(self.lang));
                self.ev.push(Event::Replace(formatted));
            }
        }
        core::mem::take(&mut self.ev)
    }

    fn now(&self) -> Option<f64> {
        if let Some(c) = &self.opt.clock {
            return Some(c());
        }
        // std::time::Instant panics on wasm32-unknown-unknown: the browser passes its clock
        #[cfg(all(feature = "std", not(target_arch = "wasm32")))]
        return Some(self.t_start.elapsed().as_secs_f64());
        #[cfg(not(all(feature = "std", not(target_arch = "wasm32"))))]
        None
    }

    /// Words out with the given texts, timed by [`spans`] from `from` (s).
    fn out(&self, ws: &[W], texts: impl Iterator<Item = String>, from: f64) -> Vec<Word> {
        let f0 = self.aud0 / FR;
        // the given texts (capitals) on the words; Khmer words cut into timed syllables, Chinese into characters
        let mut ws: Vec<W> = ws.iter().zip(texts).map(|(w, text)| W { w: text, ..w.clone() }).collect();
        ws = units(ws, self.m.asr.langs[self.lang].units);
        let sp = spans(&ws, from, |f| usize::try_from(f - f0).ok().and_then(|i| self.vf.get(i).copied()));
        ws.into_iter().zip(sp).map(|(w, (start, end))| Word { text: show_quotes(w.w, &self.m.asr.langs[self.lang]), start, end, join: w.join }).collect()
    }

    fn stream_words(&self) -> Vec<W> {
        words(&self.m.asr.pieces, &self.stoks, self.h0 as f64 / SR as f64)
    }

    /// Frames [a, b) of the kept buffer, with their voiced flags. Clamped: at a sentence end the current frame's
    /// flag is not stored yet (it then counts as unvoiced).
    fn frames(&self, a: i64, b: i64) -> (&[f32], &[bool]) {
        let f0 = self.aud0 / FR;
        let (na, nv) = (self.aud.len() / FR as usize, self.vf.len());
        let (i, j) = ((a - f0) as usize, ((b - f0) as usize).min(na));
        (&self.aud[i * FR as usize..j * FR as usize], &self.vf[i.min(nv)..j.min(nv)])
    }

    /// Samples [a, b) from the kept buffer.
    fn audio(&self, a: i64, b: i64) -> &[f32] {
        let lo = (a - self.aud0).clamp(0, self.aud.len() as i64) as usize;
        let hi = (b - self.aud0).clamp(lo as i64, self.aud.len() as i64) as usize;
        &self.aud[lo..hi]
    }

    /// Keep only the audio a re-decode can still need (open region + left context).
    fn trim(&mut self) {
        let keep = (self.open0 - CTX).max(0);
        let k = ((keep - self.aud0) / FR).max(0) as usize;
        let k = k.min(self.aud.len() / FR as usize);
        self.aud.drain(..k * FR as usize);
        self.vf.drain(..k.min(self.vf.len()));
        self.aud0 += k as i64 * FR;
        // stream tokens before that too, up to a word start (the words after it come out the same)
        let first = |t: &Token| self.h0 + t.frame as i64 * FR >= keep;
        let word = |t: &Token| self.m.asr.pieces.get(t.id as usize).is_some_and(|p| p.starts_with('▁'));
        if let Some(j) = self.stoks.iter().position(first).and_then(|i| (1..=i).rev().find(|&j| word(&self.stoks[j]))) {
            self.stoks.drain(..j);
            self.ntok = self.ntok.saturating_sub(j);
        }
    }

    /// A stream in the current language over the audio from `from` on (language switch).
    fn new_stream(&mut self, from: i64) {
        self.h0 = from;
        self.stoks.clear();
        if self.skip_stream {
            return;
        }
        self.stream = self.m.asr.stream(self.lang);
        if self.pos > from {
            let x = self.audio(from, self.pos).to_vec();
            self.stoks = self.stream.accept(&x);
        }
    }

    /// Capital after . ? ! (the re-decode sees the frozen sentence as left context and often continues it in
    /// lowercase).
    fn cap_first(&self, ws: &[W]) -> Vec<Word> {
        self.out(ws, ws.iter().enumerate().map(|(i, w)| if i == 0 && self.ended { cap(&w.w) } else { w.w.clone() }), self.last_end)
    }

    /// Frozen words go out once (commit); the open region and the live tail on every change.
    fn display(&mut self) {
        // stream words after the last word the re-decode wrote (not after the audio it saw: if it wrote nothing for
        // the end, the stream's words stay)
        let o0 = self.open0 as f64 / SR as f64;
        let after = self.open.last().map_or(o0, |w| w.te + 0.04);
        let mut tw: Vec<W> = self.stream_words().into_iter().filter(|w| w.t >= after && w.t >= o0).collect();
        // the full pass times a word earlier than the stream: the stream's copy of the re-decode's last words (or
        // a partial word piece like "дума" after "думаешь?") can pass the time filter and show twice. Stream words
        // that repeat or prefix-match the last open (or just-frozen) words within 0.8 s go
        let (lw_te, last): (Option<f64>, Vec<String>) = if let Some(lw) = self.open.last() {
            (Some(lw.te), self.open[self.open.len().saturating_sub(3)..].iter().map(|w| norm(&w.w)).collect())
        } else if let Some((te, _)) = self.last_frozen.last() {
            (Some(*te), self.last_frozen.iter().map(|(_, w)| w.clone()).collect())
        } else {
            (None, Vec::new())
        };
        if let Some(lw_te) = lw_te {
            let (mut k, mut j) = (0, 0);
            while k < tw.len() && tw[k].t < lw_te + 0.8 {
                let nt = norm(&tw[k].w);
                let Some(i) = last[j.min(last.len())..].iter().position(|w| {
                    *w == nt || (!w.is_empty() && nt.chars().count() >= 2 && (w.starts_with(&nt) || nt.starts_with(w.as_str())))
                }) else {
                    break;
                };
                j += i + 1;
                k += 1;
            }
            tw.drain(..k);
        }
        // the tail's first letter is capitalized as one string (the first word with a letter)
        let mut open = self.cap_first(&self.open);
        let from = open.last().map_or(self.last_end, |w| w.end as f64); // the tail goes on after the open words
        let mut tail: Vec<Word> = self.out(&tw, tw.iter().map(|w| w.w.clone()), from);
        if self.open.is_empty() && self.ended {
            if let Some(w) = tail.iter_mut().find(|w| w.text.chars().any(|c| c.is_alphanumeric())) {
                w.text = cap(&w.text);
            }
        }
        // a pause the end-of-turn head says the speaker goes on after: "..." on the last word shown (no mark or a
        // plain full stop) until speech comes back; shown only, never committed
        let lang = &self.m.asr.langs[self.lang];
        if let Some(w) = if tail.is_empty() { open.last_mut() } else { tail.last_mut() }.filter(|w| self.unfinished && open_end(&w.text, lang)) {
            w.text = close(&w.text, false, lang);
        }
        let mut key = String::new();
        for w in open.iter().chain([Word { text: "\0".into(), start: 0.0, end: 0.0, join: false }].iter()).chain(&tail) {
            key.push_str(&w.text);
            key.push(' ');
        }
        key.push_str(self.m.code(self.lang));
        if key != self.last_shown {
            self.last_shown = key;
            self.ev.push(Event::Partial { open, tail });
        }
    }

    fn redecode(&mut self, final_pass: bool) {
        // left context, by how the last sentence was cut: none after an end of utterance, 1 s after a dot inside a
        // re-decode, 4 s after a forced cut mid-sentence
        let a = self.aud0.max(self.open0 - self.ctx_len) / FR;
        let b = self.pos / FR; // frames (cuts and the buffer are frame aligned)
        if b * FR - self.open0 < SR / 5 {
            return;
        }
        let (x, map) = {
            let (fr, v) = self.frames(a, b);
            compress(fr, v, a)
        };
        self.dec_len = map.len() as i64 * FR;
        if map.is_empty() {
            return;
        }
        let t0 = self.now();
        // the search on this thread: other threads sleep through its small steps (fewer cycles, a few ms later);
        // in low_cpu mode, mid-sentence live refreshes use greedy (beam 1), while sentence-end / finish use opt.beam
        let beam = if self.lab_ms < 0 && self.opt.low_cpu && !final_pass { 1 } else { self.opt.beam };
        let (tk, picked) = self.m.full(&x, &self.langs, beam, true);
        if let Some(l) = picked.filter(|&l| l != self.lang) {
            // the model picked another language: the stream follows
            self.lang = l;
            self.new_stream(self.open0);
            self.ev.push(Event::Language(self.m.code(l).into()));
        }
        let secs = match (t0, self.now()) {
            (Some(a), Some(b)) => b - a,
            _ => x.len() as f64 / SR as f64 * self.opt.decode_rtf as f64,
        };
        if !self.skip_stream && x.len() >= SR as usize {
            let rtf = secs / (x.len() as f64 / SR as f64);
            if self.lab_ms < 0 && rtf > 0.45 {
                self.skip_stream = true;
                self.stoks.clear();
            }
        }
        let mult = if self.skip_stream { 1.5 } else if self.opt.low_cpu { 3.0 } else { 2.0 };
        self.gap = mult * secs * SR as f64;
        // output frames are 40 ms = one input frame: back to the original timeline
        let tk: Vec<Token> = tk.iter().map(|t| Token { frame: map[(t.frame as usize).min(map.len() - 1)] as u32, ..*t }).collect();
        let all = words(&self.m.asr.pieces, &tk, 0.0);
        let prev = core::mem::take(&mut self.open);
        // the left context's own words are dropped
        let o0 = self.open0 as f64 / SR as f64 - 0.02;
        let mut open: Vec<W> = all.into_iter().filter(|w| w.t >= o0).collect();
        // a re-decode never takes words away: if it wrote fewer words than the last one, the earlier words before its
        // first word stay
        if open.len() < prev.len() {
            let t1 = open.first().map_or(f64::INFINITY, |w| w.t - 0.1);
            let mut keep: Vec<W> = prev.into_iter().filter(|w| w.te < t1).collect();
            keep.extend(open);
            open = keep;
        }
        let ends = open.iter().filter(|w| is_end(&w.w, &self.m.asr.langs[self.lang])).map(|w| (w.te, norm(&w.w))).collect();
        self.prev_ends = core::mem::replace(&mut self.open_ends, ends);
        self.open = open;
        if self.lab_ms > 0 {
            self.ev.push(Event::Reviewed { start: self.open0, end: b * FR });
        }
        self.full_at = b * FR;
        self.full_dirty = false;
        self.ntok = self.stoks.len();
        self.commit(false);
    }

    /// The first n open words are final; the open region restarts at sample `cut`, with `ctx` samples of left context.
    fn freeze(&mut self, n: usize, cut: i64, ctx: i64) {
        if n == 0 {
            return;
        }
        let mut ws = self.open[..n].to_vec();
        if self.ended {
            ws[0].w = cap(&ws[0].w);
        }
        let ws = balance_quotes(ws);
        let words = self.out(&ws, ws.iter().map(|w| w.w.clone()), self.last_end);
        if let Some(w) = words.last() {
            self.last_end = w.end as f64;
        }
        if self.m.para.is_some() {
            self.committed.push(words.clone());
        }
        self.ev.push(Event::Commit(words));
        self.ended = is_end(&self.open[n - 1].w, &self.m.asr.langs[self.lang]);
        let start = n.saturating_sub(3);
        self.last_frozen = self.open[start..n].iter().map(|w| (w.te, norm(&w.w))).collect();
        let b = (cut as f64 / FR as f64).round() as i64 * FR;
        self.open.drain(..n);
        self.open0 = b;
        self.ctx_len = ctx;
        self.trim();
    }

    fn commit(&mut self, all: bool) {
        let ws = &self.open;
        if all {
            self.freeze(ws.len(), self.pos, 0);
            return;
        }
        let at = |j: usize| ((ws[j].te + ws[j + 1].t) / 2.0 * SR as f64).round() as i64;
        // a sentence end that the next sentence has already followed, once the re-decode heard SURE of audio after it
        // and the one before wrote it there too (one over a short stretch can end a sentence at a pause that more
        // audio shows to go on; the open text is on screen either way)
        if let Some(j) = (0..ws.len().saturating_sub(1)).rev().find(|&j| is_end(&ws[j].w, &self.m.asr.langs[self.lang])) {
            let heard = (self.full_at as f64 / SR as f64 - ws[j].te) >= SURE;
            if !heard || !self.prev_ends.iter().any(|(te, w)| (te - ws[j].te).abs() < 0.12 && *w == norm(&ws[j].w)) {
                return;
            }
            let cut = at(j);
            self.freeze(j + 1, cut, SR);
            return;
        }
        // no dot: when the re-decoded audio passes CAP, cut at the longest pause between words
        if self.dec_len > CAP && ws.len() > 1 {
            if let Some(j) = longest_pause(ws) {
                let cut = at(j);
                self.freeze(j + 1, cut, CTX);
            }
        }
    }

    /// The sentence is over (end of utterance): freeze the open text, words the re-decode did not give taken from the
    /// stream; a dot is added if the model wrote none.
    fn end_sentence(&mut self) {
        let p0 = self.pos - self.quiet * FR; // where the pause began
        if self.full_dirty || self.full_at < self.pos - FR {
            self.redecode(true);
        }
        let o0 = self.open0 as f64 / SR as f64;
        let after = self.open.last().map_or(o0, |w| w.te + 0.04);
        let lim = p0 as f64 / SR as f64 + 0.5;
        let extra: Vec<W> = self.stream_words().into_iter().filter(|w| w.t >= after && w.t >= o0 && w.t < lim).collect();
        self.open.extend(extra);
        self.spoke = false;
        self.unfinished = false;
        self.turn0 = self.pos;
        let Some(last) = self.open.last_mut() else { return };
        if !is_end(&last.w, &self.m.asr.langs[self.lang]) {
            last.w = format!("{}{}", trim_trail(&last.w, &self.m.asr.langs[self.lang]), end_mark(&self.m.asr.langs[self.lang]));
        }
        self.freeze(self.open.len(), self.pos - FR, 0);
    }

    /// End of audio with the last sentence open: if it ends with no mark or a plain full stop, the end-of-turn head
    /// (on the turn with at least 0.24 s of silence after it, as it hears a pause) decides: the speaker had finished,
    /// a full stop (kept, or added); they were cut off mid-thought, "..." (the model writes a full stop on cut-off
    /// speech too: the audio it decodes ends in silence). ? ! and "..." stay. Without the head the text stays.
    fn close_last(&mut self) {
        let lang = &self.m.asr.langs[self.lang];
        if self.open.last().is_none_or(|w| !open_end(&w.w, lang)) {
            return;
        }
        let eou_win = if self.opt.low_cpu { 10 * SR } else { 30 * SR };
        let from = self.aud0.max(self.turn0).max(self.pos - eou_win);
        let mut turn = self.audio(from, self.pos).to_vec();
        turn.resize(turn.len() + (PAD - self.quiet.min(PAD)) as usize * FR as usize, 0.0);
        let Some(p) = self.m.eou(&turn, self.lang) else { return };
        self.ev.push(Event::Eou { at: self.pos as f32 / SR as f32, p });
        if let Some(last) = self.open.last_mut() {
            last.w = close(&last.w, p > 0.5, &self.m.asr.langs[self.lang]);
        }
    }

    pub(crate) fn language_stable(&self) -> bool {
        self.gate.locked_at.is_some()
    }

    fn live(&mut self, input: Option<&[f32]>) {
        if self.langs.len() == 2 {
            if let Some(fr) = input {
                self.aud.extend_from_slice(fr);
                if self.aud.len() as i64 > REPLAY
                    && self.replay_pos.is_none_or(|cursor| cursor >= self.aud0 + 8 * FR)
                {
                    self.aud.drain(..(8 * FR) as usize);
                    self.aud0 += 8 * FR;
                }
            }
            if self.gate.reopen(self.pos, &self.stoks) {
                self.replay_pos = Some(self.aud0);
            }
            if self.alternate.is_none() && !self.language_stable() {
                let other = if self.lang == self.langs[0] { self.langs[1] } else { self.langs[0] };
                self.alternate = Some((other, self.m.asr.stream(other), Vec::new(), (self.aud0 / FR) as u32));
            }
        }
        let step = |stream: &mut crate::model::Stream, base: u32| {
            let mut out = match input {
                Some(x) => stream.accept(x),
                None => stream.finish(),
            };
            for t in &mut out { t.frame += base; }
            out
        };
        let next = step(&mut self.stream, self.stream_frame);
        let mut changed = !next.is_empty();
        self.stoks.extend(next);
        if let Some((lang, stream, tokens, base)) = &mut self.alternate {
            if let Some(cursor) = self.replay_pos {
                // Three frames per tick let the challenger catch up without
                // blocking the current language on a whole replay window.
                let end = if input.is_none() { self.pos } else { (cursor + 3 * FR).min(self.pos) };
                let audio = &self.aud[(cursor - self.aud0) as usize..(end - self.aud0) as usize];
                let mut out = stream.accept(audio);
                if input.is_none() { out.extend(stream.finish()); }
                for t in &mut out { t.frame += *base; }
                tokens.extend(out);
                self.replay_pos = (end < self.pos).then_some(end);
                if self.replay_pos.is_none() {
                    align_replay(&self.stoks, tokens, &self.m.asr.pieces, *base, self.pos);
                    changed = true;
                }
            } else {
                let next = step(stream, *base);
                changed |= !next.is_empty();
                tokens.extend(next);
            }
            // Only hypotheses that end at the same sample can compete.
            if changed && self.replay_pos.is_none() {
                let (a, b) = live_scores(&self.stoks, tokens);
                let swapped = b > a;
                if swapped {
                    core::mem::swap(lang, &mut self.lang);
                    core::mem::swap(stream, &mut self.stream);
                    core::mem::swap(tokens, &mut self.stoks);
                    core::mem::swap(base, &mut self.stream_frame);
                }
                self.gate.compare(self.pos, self.stoks.len(), a, b, swapped);
                if self.language_stable() { self.alternate = None; }
            }
        }
        if !changed && input.is_some() { return; }
        let words = self.stream_words();
        let mut tail = self.cap_first(&words);
        // A word boundary closes the previous word. The last three
        // seconds stay provisional, including the unfinished word.
        let n = if input.is_none() { words.len() } else {
            let cutoff = self.pos as f64 / SR as f64 - 3.0;
            words.windows(2).rposition(|w| w[0].te < cutoff && w[0].te < w[1].t).map_or(0, |i| i + 1)
        };
        if n > 0 {
            self.last_end = tail[n-1].end as f64;
            self.ended = is_end(&words[n-1].w, &self.m.asr.langs[self.lang]);
            self.ev.push(Event::Commit(tail.drain(..n).collect()));
            if n < words.len() {
                let frame = (words[n].t / 0.04).round() as u32;
                let start = |t: &Token| self.m.asr.pieces.get(t.id as usize).is_some_and(|p| p.starts_with('▁'));
                let cut = self.stoks.iter().position(|t| t.frame >= frame && start(t)).unwrap_or(self.stoks.len());
                self.stoks.drain(..cut);
                if let Some((_, _, tokens, _)) = &mut self.alternate {
                    let k = tokens.iter().position(|t| t.frame >= frame && start(t)).unwrap_or(tokens.len());
                    tokens.drain(..k);
                }
            }
        }
        self.ev.push(Event::Partial { open: Vec::new(), tail });
    }

    /// One 40 ms frame (the last one of the audio may be shorter; it is zero padded).
    fn frame(&mut self, fr: &[f32]) {
        let mut f = vec![0.0; FR as usize];
        f[..fr.len()].copy_from_slice(fr);
        // Only bilingual live streams retain a short replay window.
        if self.lab_ms == 0 {
            self.pos += fr.len() as i64;
            self.live(Some(fr));
            return;
        }
        // A buffer cut must not bypass the interval or the CPU budget.
        // The newest half stays open for the next scheduled pass or finish.
        if self.lab_ms > 0 && self.pos - self.open0 >= CAP {
            let cut = self.pos - CAP / 2;
            let boundary = cut as f64 / SR as f64;
            if self.full_at < cut {
                // A slow full pass can leave only streaming words at the cut.
                let after = self.open.last().map_or(self.open0 as f64 / SR as f64, |w| w.te + 0.04);
                let extra = self.stream_words().into_iter().filter(|w| w.t >= after && w.t < boundary);
                self.open.extend(extra);
            }
            let n = self.open.partition_point(|w| w.t < boundary);
            if n > 0 {
                self.freeze(n, cut, CTX);
            } else {
                self.open0 = cut;
                self.ctx_len = CTX;
                self.trim();
            }
        }
        self.aud.extend_from_slice(&f);
        self.pos += FR;
        if !self.skip_stream {
            let t0 = self.now();
            let new = self.stream.accept(fr);
            self.stoks.extend(new);
            if let (Some(a), Some(b)) = (t0, self.now()) {
                self.stream_secs += b - a;
                self.stream_aud += FR;
                // if streaming alone takes >55% of real time over >= 1 s of audio, we can't keep up running both
                // passes: drop streaming and rely on the full-context second pass directly
                if self.lab_ms < 0 && self.stream_aud >= SR && self.stream_secs / (self.stream_aud as f64 / SR as f64) > 0.55 {
                    self.skip_stream = true;
                    self.stoks.clear();
                }
            }
        }
        // Silero, 32 ms chunks; speech from p > vad_on until p <= vad_off
        let (vad_on, vad_off) = (self.m.asr.vad_on, self.m.asr.vad_off);
        self.vbuf.extend_from_slice(&f);
        while self.vbuf.len() >= CHUNK {
            let p = self.m.vad.chunk(&mut self.vst, &self.vbuf[..CHUNK]);
            self.vbuf.drain(..CHUNK);
            self.v_on = p > vad_on || (self.v_on && p > vad_off);
        }
        let voiced = self.v_on;
        // end of utterance: the end-of-turn head at 0.24 s of silence (it was trained on 0-0.5 s of silence after the
        // speech), from a second pass over the turn so far (<= 30 s); ended at P > 0.5, frozen at 0.48 s of silence so
        // the re-decode hears the word's end (speech before that cancels it); a "no" is asked again at 0.48 s; or
        // after 3 s of silence anyway (without the head: 1.6 s)
        if self.lab_ms > 0 {
            self.quiet = 0;
        } else if voiced {
            self.spoke = true;
            self.eou = false;
            self.unfinished = false;
        } else if self.spoke {
            let q = self.quiet + 1;
            self.quiet = q; // end_sentence reads where the pause began
            let head = self.m.asr.has_head();
            let eou_win = if self.opt.low_cpu { 10 * SR } else { 30 * SR };
            if head && !self.opt.low_cpu && q == 6 {
                let from = self.aud0.max(self.turn0).max(self.pos - eou_win);
                if let Some(p) = self.m.eou(self.audio(from, self.pos), self.lang) {
                    self.ev.push(Event::Eou { at: self.pos as f32 / SR as f32, p });
                    if p > 0.5 {
                        self.eou = true;
                    } else {
                        self.unfinished = true;
                    }
                }
            } else if head && q == 12 {
                // a "not done" at 0.24 s is asked again on the longer silence (still inside the head's 0-0.5 s);
                // in low_cpu mode this is the single EOU check per pause, and its time counts toward `self.gap`
                let mut end = self.eou;
                if !end {
                    let from = self.aud0.max(self.turn0).max(self.pos - eou_win);
                    let t0 = if self.opt.low_cpu { self.now() } else { None };
                    let x = self.audio(from, self.pos);
                    if let Some(p) = self.m.eou(x, self.lang) {
                        if self.opt.low_cpu {
                            let secs = match (t0, self.now()) {
                                (Some(a), Some(b)) => b - a,
                                _ => x.len() as f64 / SR as f64 * self.opt.decode_rtf as f64,
                            };
                            self.gap += 3.0 * secs * SR as f64;
                        }
                        self.ev.push(Event::Eou { at: self.pos as f32 / SR as f32, p });
                        end = p > 0.5;
                        self.unfinished = !end;
                    }
                }
                self.eou = false;
                if end {
                    self.end_sentence();
                }
            } else if q == if head { 75 } else { 40 } {
                self.end_sentence();
            }
            self.quiet = q - 1;
        }
        self.quiet = if voiced { 0 } else { self.quiet + 1 };
        self.vf.push(voiced);
        if voiced {
            self.full_dirty = true;
        }
        if self.stoks.len() > self.ntok {
            self.full_dirty = true; // the stream heard something even if the VAD did not say so
        }
        // at most ~1/3 of real time on re-decodes (1/4 in low_cpu): the next one waits for 2x (3x) the audio the last one took
        let refresh = if self.lab_ms > 0 { i64::from(self.lab_ms) * 16 } else if self.opt.low_cpu { REFRESH * 2 } else { REFRESH };
        if self.full_dirty
            && (self.pos - self.full_at) as f64 >= self.gap
            && ((self.lab_ms < 0 && self.quiet >= PAUSE) || self.pos - self.full_at >= refresh)
        {
            self.redecode(false);
        }
        self.display();
    }
}

/// What a full pass sees of frames starting at frame `a`: silence before the first speech cut to 1 s, pauses over
/// 1.6 s to 0.8 + 0.8 s (Silero can mark speech ~0.5 s late; ~2 s of leading silence made the model write nothing for a
/// whole sentence), and 0.8 s of silence after. Returns the audio and the original frame of each kept frame.
pub(crate) fn compress(fr: &[f32], v: &[bool], a: i64) -> (Vec<f32>, Vec<i64>) {
    let n = fr.len() / FR as usize;
    let voiced = |i: usize| v.get(i).copied().unwrap_or(false);
    let first = (0..n).find(|&i| voiced(i));
    let mut keep = Vec::new();
    let mut i = 0;
    while i < n {
        if voiced(i) {
            keep.push(i);
            i += 1;
            continue;
        }
        let mut j = i;
        while j < n && !voiced(j) {
            j += 1;
        }
        let lead = first.is_none_or(|f| i < f);
        for k in i..j {
            let ok = if lead { j - k <= 25 } else { j - i <= 40 || k - i < 20 || j - k <= 20 };
            if ok || (j == n && k - i < 20) {
                keep.push(k);
            }
        }
        i = j;
    }
    let mut x = Vec::with_capacity(keep.len() * FR as usize + TAIL);
    for &k in &keep {
        x.extend_from_slice(&fr[k * FR as usize..(k + 1) * FR as usize]);
    }
    x.resize(x.len() + TAIL, 0.0);
    (x, keep.into_iter().map(|k| a + k as i64).collect())
}

/// Index j of the longest gap between word j and j + 1.
pub(crate) fn longest_pause(ws: &[W]) -> Option<usize> {
    let mut best = None;
    let mut g = 0.0;
    for j in 0..ws.len().saturating_sub(1) {
        let d = ws[j + 1].t - ws[j].te;
        if d > g {
            g = d;
            best = Some(j);
        }
    }
    best
}

/// A last word the end-of-turn head may still close: no . ? ! or a plain full stop (not "..."). Not Khmer: its chat
/// style has no mark at the end of a message (and no "...").
pub(crate) fn open_end(w: &str, lang: &crate::model::LangInfo) -> bool {
    lang.code != "km" && (!is_end(w, lang) || (w.ends_with(end_mark(lang)) && !w.ends_with("...")))
}

/// The last word of the audio closed: a full stop if the speaker had finished, else "..." (a full stop taken off).
pub(crate) fn close(w: &str, finished: bool, lang: &crate::model::LangInfo) -> String {
    let base = trim_trail(w.trim_end_matches(end_mark(lang)), lang);
    if finished { format!("{base}{}", end_mark(lang)) } else { format!("{base}...") }
}


#[cfg(test)]
mod tests {
    use super::*;
    use crate::model::LangInfo;

    #[test]
    fn replay_keeps_whole_words_before_the_shared_audio() {
        let pieces = ["▁ear", "ly", "▁later", "▁new"].map(String::from);
        let token = |id, frame| Token { id, frame, logp: -0.2 };
        let live = [token(0, 40), token(1, 44), token(2, 60)];
        let mut replay = vec![token(1, 43), token(3, 60)];
        align_replay(&live, &mut replay, &pieces, 42, 4 * SR);
        assert_eq!(replay.iter().map(|t| t.id).collect::<Vec<_>>(), [0, 1, 3]);
        let mut overlap = vec![token(2, 20), token(3, 40)];
        align_replay(&live, &mut overlap, &pieces, 20, 4 * SR);
        assert_eq!(overlap.len(), 1);
        assert_eq!(overlap[0].id, 3);
    }

    #[test]
    fn auto_compares_recent_tokens_on_the_same_clock() {
        let old = Token { id: 1, frame: 100, logp: -0.02 };
        let new = Token { frame: 151, logp: -0.30, ..old };
        let (a, b) = live_scores(&[old], &[new]);
        assert!(b > a);
        assert_eq!(live_scores(&[new], &[old]), (b, a));
        assert_eq!(live_scores(&[old, new], &[new]), (b, b));
        assert_eq!(live_scores(&[old], &[old]), (old.logp, old.logp));
    }

    #[test]
    fn auto_needs_repeated_evidence_and_reopens_on_conflict() {
        let mut gate = AutoGate::default();
        for _ in 0..5 {
            gate.compare(3 * SR, 5, -0.2, -0.5, false);
            gate.compare(3 * SR, 8, -0.2, -0.22, false);
        }
        assert!(gate.locked_at.is_none());
        for _ in 0..2 { gate.compare(3 * SR, 8, -0.2, -0.5, false); }
        gate.compare(3 * SR, 8, -0.2, -0.5, true);
        for _ in 0..2 { gate.compare(3 * SR, 8, -0.2, -0.5, false); }
        assert!(gate.locked_at.is_none());
        gate.compare(3 * SR, 8, -0.2, -0.5, false);
        let token = Token { id: 1, frame: 75, logp: -0.1 };
        assert!(!gate.reopen(4 * SR, &[token; 5]));
        assert!(gate.reopen(4 * SR, &[Token { logp: -0.8, ..token }; 5]));
        assert!(gate.locked_at.is_none());
        gate.locked_at = Some(3 * SR);
        assert!(gate.reopen(6 * SR, &[token]));
        gate.locked_at = Some(3 * SR);
        assert!(gate.reopen(9 * SR, &[Token { frame: 224, ..token }]));
    }

    /// The end-of-turn rules' marks: no mark or a plain full stop is closed ("..." or the full stop); ? ! "..." stay;
    /// Khmer is never closed.
    #[test]
    fn closing_marks() {
        let (ru, km) = (LangInfo::new("ru"), LangInfo { full_stop: '។', ..LangInfo::new("km") });
        for w in ["идея", "идея.", "идея,", "идея;"] {
            assert!(open_end(w, &ru), "{w}");
            assert_eq!(close(w, false, &ru), "идея...", "{w}");
            assert_eq!(close(w, true, &ru), "идея.", "{w}");
        }
        for w in ["идея?", "идея!", "идея...", "идея…", "«идея?»"] {
            assert!(!open_end(w, &ru), "{w}");
        }
        for w in ["ទៅ", "ទៅ។"] {
            assert!(!open_end(w, &km), "{w}");
        }
    }
}
