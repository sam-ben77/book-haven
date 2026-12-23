## What the app does:

1. The app can fetch the current `torrents.json` inventory, use a previously downloaded copy, or fall back to a digest-verified snapshot included with the app. You can also import your own inventory and torrent manifests. The original `magnets.txt`, `metadata.txt`, and `torrents.json` reference files are retained in the repository.
2. Import the metadata needed for your catalog using the guided setup or local file imports. Torrent manifests can be indexed separately as needed. Large metadata collections may require substantial disk space.
3. Book Haven builds a searchable local database and maps supported books to their download files. Search and library browsing work offline. Project Gutenberg EPUB downloads use HTTPS and do not require a torrent inventory.

## What the app currently has:

Book searching and downloading, which are basically its main purpose. You can search and filter by book names, authors, and so on. You can add and organize books into collections, and mass download search results.

## What's the app built out of?

The app itself is a desktop web app, built with Electron. It uses SQLite for the catalog, inventory and download queue, DuckDB for Parquet imports, and React, Tailwind, and shadcn UI components for the frontend.
For torrent downloads, the app uses aria2c; Project Gutenberg downloads use HTTPS.

## What's missing:

Well, being its first release, not every feature I'd planned for it is there. I still have a lot of adjustments in mind, particularly about the torrent metadata discovery and the app's interface in general.

## Download

Once a release is published, download the file for your platform from [GitHub Releases](https://github.com/sam-ben77/book-haven/releases). For version `0.0.1`, the workflow uses these filenames:

| Platform | Release file |
|---|---|
| Windows x64 | `Book-Haven-0.0.1-windows-x64.exe` |
| Linux x64 (AppImage) | `Book-Haven-0.0.1-linux-x64.AppImage` |
| Linux x64 (Debian/Ubuntu) | `Book-Haven-0.0.1-linux-x64.deb` |
| macOS (Apple Silicon) | `Book-Haven-0.0.1-macos-arm64.dmg` |
| macOS (Intel) | `Book-Haven-0.0.1-macos-x64.dmg` |

## Building

You'll need npm with Node.js 22 (`>=22.12.0`) or later.

```sh
git clone https://github.com/sam-ben77/book-haven
cd book-haven
npm install
npm run build
```

Downloads in a development build need `aria2c` on your `PATH`; installers include it. `npm run check:aria2` checks your copy.

To build installers without publishing them, dispatch `desktop-build.yml` against a branch. Running the workflow for a version tag matching `package.json` publishes the verified installers and `SHA256SUMS` after all platform builds pass. Verify the downloads using the checksums; build attestations are also available when supported by GitHub.

## Donation

If you feel like this work deserves appreciation and want to support, you can do so via Crypto:
- **Bitcoin (BTC):** `tb1qkrnhsjedvt8m5vuncsh5dq96quvqvh69xzey2jfjd2wxuj9yqtsqwfl0a3`
- **Monero (XMR):** `46o7cjbQtvkLmK1fKP2n8BVbeu62nmUWxcQktoW67HgHdjxkZSyZxVzdwms9Kftz6mHPGgRY4AH9cBEiGS76e2ht8nQmHZK`

## Contact
Email me at: `blast.clockhand@proton.me`