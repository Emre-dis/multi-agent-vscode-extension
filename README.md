# Multi-Agent VS Code Extension

## Overview

Multi-Agent VS Code Extension is a TypeScript-based Visual Studio Code extension for coordinating specialized coding agents from an interactive sidebar and webview. The extension keeps per-agent sessions, lets users choose available Gemini-backed model modes, forwards prompts to a Python bridge, and displays agent responses inside the VS Code UI.

The repository is prepared from the original `hive-extension` project as a source-first GitHub draft. It does not include installed dependencies, local virtual environments, generated extension bundles, private environment variables, or runtime logs.

## Key Features

- VS Code activity bar container and sidebar view for agent sessions.
- Interactive webview panel for creating, selecting, editing, and deleting agents.
- Per-agent model selection using the model registry in `src/ModelRegistry.ts`.
- Persistent Python bridge process for dispatching prompts to the backend.
- Backend tool declarations for reading files, writing files, and running terminal commands.
- Skill prompts for refactoring, review, debugging, testing, architecture, optimization, documentation, and research workflows.
- Workspace state persistence for saved agents.

## Multi-Agent Architecture

The extension stores agent definitions in VS Code workspace state and renders them through a Tree View plus a webview workspace. Each agent has an ID, name, model ID, optional folder path, file list, chat history, and status.

Prompt execution flows through these components:

1. `src/extension.ts` activates the extension, registers commands, and creates the sidebar tree view.
2. `src/SwarmPanelProvider.ts` manages the main webview, agent state, folder selection, file listing, model changes, and prompt submission.
3. The provider starts `backend/bridge/hive_bridge.py` as a persistent Python process.
4. The bridge loads optional skill instructions from `backend/skills/`, builds a system prompt from active file context, and dispatches the request through Gemini API or Gemini CLI modes.
5. Backend tool calls can read files, write files, or run terminal commands when the selected model requests them.

The copied backend also includes the original `backend/antigravity-swarm` orchestration scripts used by the bridge context. Runtime state directories such as `.swarm`, logs, and local virtual environments are intentionally excluded.

## VS Code Integration

The extension manifest contributes:

- Activity bar container: `hive`
- Sidebar view: `hive.sidebar`
- Command: `hive.openSwarm`
- Command: `hive.openAgent`
- Activation events for startup, command execution, and sidebar view opening

The main extension entry point is `./dist/extension.js`, generated from `src/extension.ts` by the build script.

## Available Commands

| Command | Title | Purpose |
| --- | --- | --- |
| `hive.openSwarm` | `Swarm IDE: Aç` | Opens or focuses the main multi-agent webview. |
| `hive.openAgent` | `Swarm IDE: Agent Aç` | Opens the webview with a selected agent from the sidebar. |

## Repository Structure

```text
multi-agent-vscode-extension/
├── backend/
│   ├── antigravity-swarm/
│   │   ├── scripts/
│   │   ├── requirements.txt
│   │   ├── subagents.yaml
│   │   └── swarm-config.yaml
│   ├── bridge/
│   │   └── hive_bridge.py
│   └── skills/
├── media/
│   └── swarm.svg
├── src/
│   ├── extension.ts
│   ├── SwarmPanelProvider.ts
│   ├── ModelRegistry.ts
│   ├── AgentSessionManager.ts
│   ├── ChatBackendRouter.ts
│   └── SwarmBridge.ts
├── package.json
├── package-lock.json
├── tsconfig.json
├── .gitignore
└── .vscodeignore
```

## Requirements

- Visual Studio Code compatible with `^1.85.0`
- Node.js and npm
- Python available on PATH, or a custom Python executable configured with `hive.pythonPath`
- Python packages from `backend/antigravity-swarm/requirements.txt`
- `google-genai` when using Gemini API mode
- `GEMINI_API_KEY` environment variable for Gemini API mode
- Gemini CLI installed separately when using CLI-backed model modes

The backend virtual environment is intentionally not included in this repository draft.

## Installation from Source

```bash
npm ci
```

Create and activate a backend virtual environment if you want an isolated Python setup:

```bash
python -m venv backend/antigravity-swarm/.venv
python -m pip install -r backend/antigravity-swarm/requirements.txt
python -m pip install google-genai
```

Set `GEMINI_API_KEY` in your operating system environment before launching VS Code if you want to use Gemini API modes.

## Build and Run

Compile the extension bundle:

```bash
npm run compile
```

Open the folder in VS Code and use the Extension Development Host workflow to run the extension from source.

The project currently defines these npm scripts:

```bash
npm run compile
npm run watch
```

There are no `lint` or `test` scripts in the root `package.json`.

## Usage

1. Start the extension in an Extension Development Host.
2. Open the Swarm IDE activity bar view.
3. Use `Swarm IDE: Aç` to open the webview.
4. Create an agent, select a workspace folder, choose an available model, and send prompts through the chat panel.
5. Use the sidebar to reopen an existing agent session.

## Configuration

The model registry is defined in `src/ModelRegistry.ts`. The verified available modes are:

- `gemini-flash-api`
- `gemini-pro-api`
- `gemini-flash-cli`
- `gemini-pro-cli`

The backend bridge reads `GEMINI_API_KEY` from the environment for API-backed modes. No `.env` file is required by the current code.

The Python executable is configured through the VS Code setting `hive.pythonPath`. Leave it empty to use `python` on Windows or `python3` on Linux/macOS from PATH, or set it to a specific interpreter path if your environment requires one.

## Limitations

- The backend Python executable can be configured with `hive.pythonPath`; the default fallback depends on the operating system PATH.
- Root-level automated tests are not defined.
- Linting is not configured in `package.json`.
- Gemini API mode requires a valid `GEMINI_API_KEY`.
- CLI modes require a separately installed Gemini CLI.
- The extension includes tool execution capabilities, so it should be reviewed carefully before use on sensitive workspaces.
- Some UI strings in the source are Turkish because they come from the original project.

## Future Improvements

- Make the Python executable path configurable through VS Code settings.
- Add automated extension tests.
- Add a lint script and formatting rules.
- Document packaging with `vsce` after the runtime dependency strategy is finalized.
- Add screenshots when real extension screenshots are available.

## License

The root extension project does not currently include a top-level license file. The copied `backend/antigravity-swarm` component includes its own MIT license file. Add a verified top-level license before publishing this repository publicly.
