# AddOn Ledger

A desktop addon manager for World of Warcraft. AddOn Ledger keeps each game installation's addon library separate.

## Install

Download an installer from [GitHub Releases](https://github.com/OminousOne/WoWAddonManager/releases). Each successful build from a push to `main` publishes a new release. To upgrade, download and install a newer build.

- **macOS** — Open the DMG for your Mac (`arm64` for Apple Silicon, `x64` for Intel) and drag AddOn Ledger into Applications. These builds use ad-hoc signing and may be blocked by Gatekeeper.
- **Linux x64** — On Debian or Ubuntu, install the downloaded `.deb` with `sudo apt install ./<filename>.deb` (replace `<filename>` with the downloaded name). On other distributions, make the AppImage executable and launch it.
- **Windows x64** — Run the `.exe` installer. The installer has no publisher signature.

## Run from source

Install Node.js 24 or later, then run:

```sh
npm ci
npm start
npm test
```

The app scans common Battle.net locations on macOS and Windows and common Wine and Lutris locations on Linux. Use **Add installation** for custom Battle.net locations or Wine and Proton prefixes. Select either the World of Warcraft root or a client folder such as `_retail_`. Switch installations with the sidebar selector and use **Rescan library** after changing files outside the app.

## Discover and install

Open **Discover** to browse addons for the selected client or search across game editions. A search result with **No compatible release** can still be opened to check its supported versions. Click an addon card to see its full description, release notes, and screenshots when the provider offers them.

WoWInterface, Tukui, and WowUp Hub work out of the box. WowUp Hub indexes addons published on GitHub and GitLab, including WoW Forever releases. To include CurseForge results in the app, save your [CurseForge API key](https://support.curseforge.com/support/solutions/articles/9000208346) in **Sources** or launch with the `CURSEFORGE_API_KEY` environment variable. Without a key, searches across all enabled sources offer a link to run the same search on the CurseForge website. CurseForge authors control whether their addons may be distributed by third-party clients.

An install can contain several addon folders. AddOn Ledger groups those folders as one package. To migrate a manually installed addon, find it in Discover and choose **Install**. If the archive overlaps any manual folders, the app lists them and asks before replacing them. The migrated addon then receives catalog updates.

## Maintain a library

- **Check updates** refreshes release information for managed catalog addons. The app also checks in the background when you open or switch installations.
- **Update all** applies available updates for the selected client and skips pinned addons. Open an addon's details to pin it, repair the currently installed release when the provider still offers it, or remove it.
- **Import ZIP** adds a local addon archive to the selected client. ZIP imports and manually installed folders do not participate in catalog update checks.
- Managed removals affect the recorded addon folders under `Interface/AddOns`. WoW's `WTF` folder and saved settings are preserved.

## Build a custom addon (Beta)

Open **Build addon** and select a WoW client with a detected game version. Choose **Codex** to connect a ChatGPT account in the browser, or choose **Claude** and check an existing Claude Code login after signing in with `claude auth login`. Either provider also accepts an API key saved using your system's secure storage. Inference uses the connected account or key and is subject to the provider's usage limits.

Name the addon and describe what it should do. Ledger sends the request and any current draft Lua to the selected provider through the Claude Agent SDK or Codex SDK. Review or edit the generated Lua, or describe a change and generate a revision. The builder keeps one draft on this device between launches.

**Install addon** installs the draft as a local addon for a matching WoW client. Installing the same draft again replaces its earlier installation through the library's normal transaction flow. **Export ZIP** saves a standalone addon archive. Ledger validates Lua syntax and creates the TOC for the draft's target when you install or export. Test the result in WoW to verify its behavior.

## Build desktop packages

On each target OS with Node.js 24, run:

```sh
npm ci
npm test
npm run package
```

The packages are written to `dist/`. The GitHub Actions **Desktop builds** workflow also builds each target and launches the packaged app against temporary Retail and Classic libraries. Pull requests and manual runs make their builds available as workflow artifacts.
