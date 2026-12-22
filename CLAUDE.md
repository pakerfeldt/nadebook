# Nadebook

## Writing rules

- Never use the middle dot "·" (U+00B7) as a separator, anywhere: site UI, capture app UI, page
  titles, docs, commit messages, or replies. Use plain punctuation instead (a comma, a colon,
  "1." numbering, or spacing between items).

## Capture program version

- The capture program's version is one whole number in `tools/capture/app.json` (shown as v1, v2, ...).
  Raise it by one whenever `tools/capture/nadebook.ps1`, `install.ps1`, `nadebook.vbs` or the cfg files
  change, before releasing: running programs only offer an update when the server has a higher number.
