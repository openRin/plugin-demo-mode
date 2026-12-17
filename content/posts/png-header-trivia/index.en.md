---
id: "post-png-header-trivia"
type: "post"
slug: "png-header-trivia"
locale: "en"
title: "The Defensive Engineering Inside PNG's 8-Byte Header"
summary: "A byte-by-byte breakdown of PNG's magic number (89 50 4E 47 0D 0A 1A 0A) and how it was built to survive 7-bit gateways, FTP text-mode mangling, and MS-DOS terminals."
status: "published"
listed: true
pinned: false
cover: "./cover.jpg"
tags:
  - "Trivia"
  - "File Formats"
  - "Encoding"
createdAt: "2025-11-24T14:50:00.000Z"
updatedAt: "2025-11-24T14:50:00.000Z"
publishedAt: "2025-11-24T14:50:00.000Z"
---

While debugging an image upload bug the other day, I ran `hexdump -C` on a test file:

```text
00000000  89 50 4e 47 0d 0a 1a 0a  00 00 00 0d 49 48 44 52  |.PNG........IHDR|
```

Most file signatures are simple: GIF uses `GIF89a`, PDF uses `%PDF`, and ZIP uses `PK\x03\x04`. PNG packs a strange string of control characters into its opening 8 bytes: `89 50 4E 47 0D 0A 1A 0A`.

I used to think this was just 8-byte alignment padding. The W3C PNG specification proved otherwise: those 8 bytes are a diagnostic probe built for 1995's chaotic file transfers.

![Byte-by-byte breakdown of the 8-byte PNG signature](./0001.png)

## Breaking Down the 8 Bytes

| Offset | Hex | Meaning | What It Catches |
| :--- | :--- | :--- | :--- |
| 0 | `0x89` | High-bit-set byte | 7-bit channel stripping |
| 1-3 | `50 4E 47` | ASCII `PNG` | Human-readable label |
| 4-5 | `0D 0A` | `\r\n` (DOS CRLF) | FTP ASCII newline mangling |
| 6 | `0x1A` | `Ctrl-Z` (DOS EOF) | Stops `TYPE` terminal flood |
| 7 | `0x0A` | `\n` (Unix LF) | Reverse LF-to-CRLF expansion |

### 1. Byte 0 (`0x89`): Catching 7-Bit Stripping

In the mid-1990s, many mail gateways and serial links were not 8-bit clean and silently cleared each byte's eighth bit.

`0x89` is `1000 1001` in binary. If a 7-bit link strips the high bit, `0x89` becomes `0x09` (a tab). Decoders catch the corruption immediately instead of feeding broken data into zlib. Outside standard ASCII, `0x89` also marks the file as binary.

### 2. Bytes 1–3 (`50 4E 47`): Plain ASCII `PNG`

Nothing clever here, just `PNG` in uppercase. Opening the file in a text editor or `cat` still reveals what it is on line one.

### 3. Bytes 4–5 (`0D 0A`): The FTP Text-Mode Trap

Early FTP users often forgot to switch from `ASCII` to `BINARY` mode. Text mode rewrites line endings across systems: `\r\n` (`0D 0A`) becomes `\n` (`0A`) on Unix, or `\r` (`0D`) on classic Mac OS.

Embedding `\r\n` in the header turns the signature into a tripwire. An ASCII-mode transfer alters bytes 4 and 5, failing validation on the spot.

### 4. Byte 6 (`0x1A`): Saving MS-DOS Terminals

`0x1A` is ASCII `SUB`, which doubled as `Ctrl-Z` (end-of-file) on CP/M and MS-DOS.

Users back then routinely ran `TYPE filename` to inspect files. Running `TYPE` on a binary image dumped kilobytes of garbage to the screen while `0x07` bytes rang the PC speaker nonstop. Placing `0x1A` at byte 6 makes `TYPE` stop right after `.PNG`, keeping the terminal clean.

### 5. Byte 7 (`0x0A`): One Last Newline Check

The final `\n` (`0x0A`) catches the opposite bug: tools that expand Unix LF into DOS CRLF, turning `1A 0A` into `1A 0D 0A`.

## Check All 8 Bytes in Your Code

Checking only `89 50 4E 47` is a common shortcut, but verifying all 8 bytes takes one loop:

```ts
const PNG_SIGNATURE = new Uint8Array([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a,
]);

export function isValidPngHeader(bytes: Uint8Array): boolean {
  if (bytes.length < 8) return false;
  for (let i = 0; i < 8; i++) {
    if (bytes[i] !== PNG_SIGNATURE[i]) return false;
  }
  return true;
}
```

Stopping at 4 bytes lets newline-mangled files enter your `IHDR` parser and fail later with cryptic CRC errors. Checking all 8 rejects transport damage at the door.

Even in an era of UTF-8 and 8-bit clean networks, `89 50 4E 47 0D 0A 1A 0A` remains a sharp piece of defensive engineering.
