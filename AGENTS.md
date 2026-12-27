# Murmur

Murmur transcribes Spanish and English speech locally in a browser. The agent-first API gives a program the same recognition, correction and cancellation controls as the playground. A host owns its editor, user actions and borrowed media. The recognizer works without playground elements. Neither the engine nor the demo sends speech or text to a service.

## Acceptance

- The browser accepts one classic script, validates its assets and runs TinyASR in workers. An independent page can use every input without a build step.
- Each take preserves its confirmed prefix and reports timed words, incomplete decoding and actual correction coverage. The host can discard a take without receiving a final event.
- A release pairs an immutable asset tree with the matching offline archive, source, notices and guide. Reviewers verify rights, history and browser behavior before the maintainer approves public access.

## Resources

The release guide in help.html describes the interface. DESIGN.md explains the boundaries. The book in docs/chapters covers use and development.

## Changes

Changes land through an issue, a worktree and a reviewed PR. The Makefile defines the test tiers. The repository uses English for code and documentation. Performance reports identify the physical phone or idle machine. A shared server supplies functional evidence only.
