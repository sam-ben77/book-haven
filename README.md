## What the app does:

1. The app fetches the current `torrents.json` list and downloads most if not all of the torrent files, including the metadata. This requires about 4–5 GB of disk space.
   You can optionally skip downloading most of the other torrent files if you only want the metadata. Preserving these torrents is why this step is here, but know that it is required for step 3 and building the database.
2. The app downloads the metadata torrents—only the ones that include book information. I haven't programmed the app to download the cover art and some other information and stuff the torrents have. It's over 2 TB in size. There is an option to download it anyways, but know that the app doesn't use it currently.
3. The app then uses the metadata to build an entire searchable database right on your disk. It maps each and every book in that database to its torrent file and the index in that file list of that torrent so search and single book downloading work.
4. After the database is built, the app features should work flawlessly.

## What the app currently has:

Book searching and downloading, which are basically its main purpose. You can search and filter by book names, authors, and so on. You can add and organize books into collections, and mass download search results.

## What's the app built out of?

The app itself is a desktop web app, built with Electron. The app uses DuckDB as its database, and the frontend is built with React, Tailwind, and shadcn UI components.
For downloading, the app currently makes use of Aria2c.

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

To build installers on GitHub without publishing them, run the `desktop-build.yml` workflow by hand. Pushing a version tag such as `v0.0.1` also publishes a release.

## Donation

If you feel like this work deserves appreciation and want to support, you can do so via Crypto:
- **Bitcoin (BTC):** `tb1qkrnhsjedvt8m5vuncsh5dq96quvqvh69xzey2jfjd2wxuj9yqtsqwfl0a3`
- **Monero (XMR):** `46o7cjbQtvkLmK1fKP2n8BVbeu62nmUWxcQktoW67HgHdjxkZSyZxVzdwms9Kftz6mHPGgRY4AH9cBEiGS76e2ht8nQmHZK`

## Contact
Email me at: `blast.clockhand@proton.me`