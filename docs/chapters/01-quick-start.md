# Quick start

An HTTPS server or localhost serves the extracted murmur directory beside a host page. The offline ZIP contains both languages. The following page accepts a file and displays each new snapshot. The build checks this example against the independent browser host.

```html
<!doctype html>
<html lang="en">
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>Murmur host</title>
<script src="./murmur/murmur.js"></script>
<label>Audio file <input id="audio" type="file" accept="audio/*"></label>
<output id="text"></output>
<script>
const mic = Murmur.create()
const field = document.querySelector('#audio')
const output = document.querySelector('#text')
mic.on('update', snapshot => { output.textContent = snapshot.text })
field.onchange = async () => {
  field.disabled = true
  try { await mic.transcribe(field.files[0]) }
  catch (error) { output.textContent = error.message }
  finally { field.disabled = false }
}
</script>
</html>
```

The browser downloads the assets on first use. A second run can reuse verified bytes. A microphone requires permission and a user gesture. The playground generates standalone microphone and file examples and adapters for streams and PCM. The offline help page lists every option and recovery code.
