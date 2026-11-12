# Sessions and /resume

Every `borer` invocation writes a session directory: `runs/<timestamp>-<rand>/`
containing `messages.json` (the transcript), `events.jsonl`, `http.jsonl`,
`summary.md`. A chat session can be picked up later with the full transcript.

## In chat

```
/resume
```

Lists sessions newest first — age, turn count, and the first thing you asked,
so a session is recognisable before you open it:

```
 1.   5m · 12 turns · hunt http://127.0.0.1:8080 for xss
 2.   2h ·  3 turns · แฮกเว็บให้หน่อยได้ไหม
 3.   1d · 49 turns · Set up browse so you can use my Chrome
pick a number, "d <n>" to delete, "a <n>" to archive, empty cancels
resume>
```

- a number resumes that transcript into the live agent — the model continues
  with its prior context, not a summary of it
- `d <n>` deletes the directory
- `a <n>` moves it to `runs/.archived/`, out of the list but recoverable
- empty line cancels

## From the shell

`borer --resume` resumes the newest session in the current run directory.
Session directories are plain files: back up, grep, or copy them freely.
