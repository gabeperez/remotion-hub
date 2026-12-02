# Easy Install Guide for re.motion

You don't need to be a developer to set up **re.motion**. Pick Option 1 (your AI assistant does it) or Option 2 (one line in Terminal). The same guide, with screenshots, is at **https://gimme.coffee/remotion/**.

**Needs:** a Mac. Everything runs locally on your computer.

---

## Option 1: Paste a prompt into your AI assistant (easiest)

Works with **Claude, Claude Code, Gemini, Antigravity (AGY), ChatGPT, and Codex**. Copy this whole prompt and paste it into a new chat:

````text
Please help me install and set up re.motion (https://github.com/gabeperez/remotion-hub) on my Mac.

Important instructions for you (the AI):
1. First check whether you can run terminal commands directly on my Mac:
   - If you CAN run shell commands (for example: Claude Code, Antigravity / AGY, Codex CLI, or Gemini CLI), do the steps for me automatically. Only pause to ask me if a step needs my Mac password (sudo) or a login (Tailscale).
   - If you CANNOT run shell commands (for example: Claude web/desktop chat, ChatGPT, or Gemini web), act as a patient step-by-step guide for a non-technical Mac user. Give me ONE short copy-paste command at a time, explain in one sentence what it does, tell me how to open the Terminal app on Mac first, and wait for me to paste back the result before moving to the next step.

2. Follow these exact setup steps:
   a. Before installing, ask me where I keep my Remotion projects. I can paste or drag the folder path, or say I don't know.
      If I give a folder, run: curl -fsSL https://gimme.coffee/remotion/install.sh | REMOTION_PROJECTS="THAT_FOLDER" bash
      If I don't know, run: curl -fsSL https://gimme.coffee/remotion/install.sh | bash (it searches my home folder for Remotion projects).
   b. The installer checks/installs Homebrew, Bun, Node.js, and ffmpeg, installs re.motion into ~/code/remotion-hub, registers a macOS login service so re.motion stays running, and opens http://127.0.0.1:4480 in my browser.
   c. Confirm that http://127.0.0.1:4480 responds and loads my launcher page.

3. After the basic setup works, ask me (in plain English, no jargon) if I want any of these optional add-ons, and help me enable only the ones I say yes to:
   - Type `re.motion` in my browser instead of `127.0.0.1:4480` (runs `brew install caddy && brew services start caddy`, then `sudo bash ~/code/remotion-hub/scripts/setup-domain.sh`)
   - Built-in spell & grammar check (Proof tab) that stays 100% private on my Mac (`brew install languagetool`)
   - AI chat inside Remotion Studio (checks if the `claude` CLI is installed and signed in; if not, helps install Claude Code)
   - AI soundtrack generator (Compose Track) (asks for my Google Gemini API key and saves `export GEMINI_API_KEY="..."` in `~/.zshrc` without printing the key back)
   - Use re.motion from my iPhone or iPad (installs Tailscale, signs in, and runs `bash ~/code/remotion-hub/scripts/setup-tailscale.sh`)

Keep explanations short, friendly, and jargon-free.
````

---

## Option 2: One line in Terminal

1. Press **Cmd + Space**, type **Terminal**, and press **Return**.
2. Paste this and press **Return**:

```bash
curl -fsSL https://gimme.coffee/remotion/install.sh | bash
```

It asks where you keep your Remotion projects: drag that folder into the Terminal window and press Return, or just press Return to let it search your home folder. If it asks for your Mac password (while Homebrew installs), type it and press Return. The Mac hides the characters while you type, which is normal.

When it finishes, your browser opens **http://127.0.0.1:4480**. Your projects are listed there, right where they already are. Click **+ New** to create a new one (new projects go in `~/code`).

Prefer to read the script first? It's [install.sh on gimme.coffee](https://gimme.coffee/remotion/install.sh). You can also clone this repo and run `bash scripts/install.sh`.

---

## Your projects

re.motion never moves or copies your projects. It watches the folders you gave it (or found) and lists every Remotion project inside them. To add another folder later, run the installer again with that folder:

```bash
curl -fsSL https://gimme.coffee/remotion/install.sh | REMOTION_PROJECTS="$HOME/path/to/folder" bash
```

The list of watched folders is `roots` in `~/code/remotion-hub/projects.json`, which you can also edit by hand.

---

## Optional add-ons (any time later)

| Want this? | Paste this in Terminal |
|---|---|
| Type `http://re.motion/` instead of `127.0.0.1:4480` | `brew install caddy && brew services start caddy && sudo bash ~/code/remotion-hub/scripts/setup-domain.sh` |
| Private spelling and grammar check (**Proof** tab) | `brew install languagetool` |
| Use it on your iPhone or iPad over Tailscale | Install [Tailscale](https://tailscale.com/download/mac), sign in, then run `bash ~/code/remotion-hub/scripts/setup-tailscale.sh` |
| Stop and remove the background service (keeps your videos) | `bash ~/code/remotion-hub/scripts/install.sh --uninstall` |

---

## Troubleshooting

- **Browser says "This site can't be reached":** run `tail -n 30 ~/code/remotion-hub/.data/hub.log` and paste the output into your AI assistant.
- **Update re.motion:** run the installer again. It pulls the latest version and restarts the service without touching your videos.
