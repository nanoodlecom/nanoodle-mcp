# Changelog

## 0.22.2

- Updated `nanoodle` to 0.36.2. Saved tools and run budget checks now use the catalog’s source, output and minimum rates for Seedance 2.0 Turbo and Mini edits, 2.5 and 2.6, MAGI 2.5, DreamActor V2, 3D to Video, Video Background Remover Pro, Depth Pro 2 and Kandinsky Video SR.
- Seedance 2.6 and Flash estimates now measure the primary video in reference mode. Unknown lengths, clips over 30 seconds and additional video references leave the step unpriced.
- Corrected MP4 length estimates for reordered frames. A 9.1-second clip counts as ten started seconds for a Seedance 2.6 edit.
- Hosted custom workflows still refuse these jobs because the server cannot verify a spending limit for them.
