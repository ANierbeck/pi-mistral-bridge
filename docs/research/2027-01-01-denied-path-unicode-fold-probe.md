# Unicode spellings of a denied path on macOS APFS

Measured on 2027-01-01 for
[the deny-matching plan](../plans/2027-01-01-denied-path-unicode-fold.md).

Temporary directory on a case-insensitive APFS volume; macOS 27.3.1, Node
26.15.1; synthetic file names only.

| Spelling of the variant | APFS: same file | `toLowerCase` | chosen fold |
|---|---|---|---|
| U+017F for `s` | yes | no | yes |
| U+00DF, U+1E9E for `ss` | yes | no | yes |
| U+FB00–U+FB06 for `ff` … `st` | yes | no | yes |
| composed / decomposed (also mark order, U+0345) | yes | no | yes |
| U+212A for `k`, U+212B for U+00C5 | yes | yes | yes |
| U+0130 for `i` + U+0307 | yes | yes | yes |
| U+0131 for `i` | no | no | yes (over-denies) |
| U+0130 for `i` | no | no | no |
| ZWNJ, soft hyphen, full-width letter, trailing space | no | no | no |

- On disk: every code point from U+0080 to U+2FA1F whose case-folded, lowered or
  NFKD form consists of `a`–`z`, `.` and `_` was compared with that ASCII name.
  APFS resolved 11 code points to it (U+00DF, U+017F, U+1E9E, U+212A,
  U+FB00–U+FB06).
- In memory: over all code points up to U+2FA1F, the chosen fold matches every
  pair of a code point with its full case folding (Python `casefold`), NFD, NFC
  and lower-case form, and it keeps every group that `toLowerCase` equated. The
  candidate `NFC → upper → lower` fails both checks on U+1E9E.
- Not checked: other macOS or Node versions, and multi-code-point equivalences
  other than the ones above.
