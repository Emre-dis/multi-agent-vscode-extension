import json
import subprocess
import sys
import os
import time
from pathlib import Path
from datetime import datetime

if hasattr(sys.stdout, "reconfigure"):
    sys.stdout.reconfigure(encoding="utf-8")
if hasattr(sys.stderr, "reconfigure"):
    sys.stderr.reconfigure(encoding="utf-8")

ROOT = Path(__file__).resolve().parents[1]
SWARM_DIR = ROOT / "antigravity-swarm"
SKILLS_DIR = Path(__file__).resolve().parent.parent / "skills"

PROVIDER_MAP = {
    "gemini-flash-api": ("gemini-api", "gemini-2.5-flash", "gemini-flash-cli"),
    "gemini-pro-api":   ("gemini-api", "gemini-2.5-pro",   "gemini-pro-cli"),
    "gemini-flash-cli": ("gemini-cli", "gemini-2.5-flash", None),
    "gemini-pro-cli":   ("gemini-cli", "gemini-2.5-pro",   None),
}

SKILL_FILE_MAP = {
    "refactor":  "refactor.txt",
    "review":    "review.txt",
    "debug":     "debug.txt",
    "test":      "test.txt",
    "architect": "architect.txt",
    "optimize":  "optimize.txt",
}

_file_content_cache = {}
_gemini_client = None

TOOLS = [
    {
        "name": "read_file",
        "description": "Read the full content of a file from disk.",
        "parameters": {
            "type": "object",
            "properties": {
                "file_path": {"type": "string", "description": "Absolute path to the file."}
            },
            "required": ["file_path"]
        }
    },
    {
        "name": "write_file",
        "description": "Write content to a file on disk. Creates or overwrites the file.",
        "parameters": {
            "type": "object",
            "properties": {
                "file_path": {"type": "string", "description": "Absolute path to the file."},
                "content": {"type": "string", "description": "Full content to write."}
            },
            "required": ["file_path", "content"]
        }
    },
    {
        "name": "run_terminal",
        "description": "Run a terminal command and return its output.",
        "parameters": {
            "type": "object",
            "properties": {
                "command": {"type": "string", "description": "Shell command to run."},
                "working_dir": {"type": "string", "description": "Working directory. Optional."}
            },
            "required": ["command"]
        }
    }
]


def execute_read_file(file_path: str) -> str:
    try:
        p = Path(file_path)
        if not p.exists():
            return f"ERROR: File not found: {file_path}"
        content = p.read_text(encoding="utf-8", errors="replace")
        _file_content_cache[file_path] = content
        return content
    except Exception as e:
        return f"ERROR: {e}"


def execute_write_file(file_path: str, content: str) -> str:
    try:
        p = Path(file_path)
        p.parent.mkdir(parents=True, exist_ok=True)
        p.write_text(content, encoding="utf-8")
        _file_content_cache[file_path] = content
        return f"SUCCESS: Written {len(content)} chars to {file_path}"
    except Exception as e:
        return f"ERROR: {e}"


def execute_run_terminal(command: str, working_dir: str = None) -> str:
    blocked = ["rm -rf", "format", "del /f", "rmdir /s", "shutdown", "reboot"]
    for b in blocked:
        if b in command.lower():
            return f"ERROR: Blocked command: {b}"
    try:
        result = subprocess.run(
            command,
            shell=True,
            capture_output=True,
            text=True,
            timeout=30,
            cwd=working_dir or str(SWARM_DIR),
            encoding="utf-8",
            errors="replace"
        )
        out = result.stdout.strip()
        err = result.stderr.strip()
        output = out
        if err:
            output += f"\nSTDERR: {err}"
        return (output or f"Exit code: {result.returncode}")[:3000]
    except subprocess.TimeoutExpired:
        return "ERROR: Timed out (30s)"
    except Exception as e:
        return f"ERROR: {e}"


def dispatch_tool(name: str, args: dict) -> str:
    if name == "read_file":
        return execute_read_file(args.get("file_path", ""))
    if name == "write_file":
        return execute_write_file(args.get("file_path", ""), args.get("content", ""))
    if name == "run_terminal":
        return execute_run_terminal(args.get("command", ""), args.get("working_dir"))
    return f"ERROR: Unknown tool: {name}"


def load_skill(skill_id: str) -> str:
    if not skill_id or skill_id == "none":
        return ""
    fn = SKILL_FILE_MAP.get(skill_id)
    if not fn:
        return ""
    p = SKILLS_DIR / fn
    if not p.exists():
        return ""
    try:
        return p.read_text(encoding="utf-8").strip()
    except Exception:
        return ""


def detect_lang(file_name: str, file_content: str) -> str:
    ext = Path(file_name).suffix.lower()
    lang_map = {
        '.py': 'Python',
        '.ts': 'TypeScript',
        '.tsx': 'TypeScript(React)',
        '.js': 'JavaScript',
        '.java': 'Java',
        '.cs': 'C#',
        '.go': 'Go',
        '.rs': 'Rust'
    }
    lang = lang_map.get(ext, 'Unknown')
    fw_map = {
        'torch': 'PyTorch',
        'tensorflow': 'TensorFlow',
        'sklearn': 'scikit-learn',
        'pandas': 'pandas',
        'numpy': 'numpy',
        'fastapi': 'FastAPI',
        'flask': 'Flask'
    }
    fws = [v for k, v in fw_map.items() if k in file_content.lower()]
    return f"Language: {lang}" + (f" | Frameworks: {', '.join(fws[:4])}" if fws else "")


def get_sys_ctx(file_path: str) -> str:
    import platform
    proj = Path(file_path).parent.name if file_path else "unknown"
    return f"OS: {platform.system()} {platform.release()} | Project: {proj}"


def summarize_history(history: list) -> str:
    if not history or len(history) <= 4:
        return ""
    lines = []
    for msg in history[:-4]:
        role = "User" if msg.get("role") == "user" else "Assistant"
        lines.append(f"  [{role}]: {msg.get('content', '')[:120]}...")
    return "Earlier conversation:\n" + "\n".join(lines)


def build_system_prompt(file_name, file_path, file_content, skill_id, history):
    skill = load_skill(skill_id)
    role = skill if skill else "You are an expert AI coding agent."
    now = datetime.now().strftime("%d %B %Y, %H:%M")
    hist = summarize_history(history or [])

    parts = [
        role,
        f"DATE: {now}",
        f"SYSTEM: {get_sys_ctx(file_path)}",
        f"FILE CONTEXT: {detect_lang(file_name, file_content)}",
        f"ACTIVE FILE: {file_path}",
        (
            "You are an autonomous coding agent with tools:\n"
            "- read_file: read any file\n"
            "- write_file: write/modify files directly\n"
            "- run_terminal: execute commands\n\n"
            "When asked to fix/refactor/improve code, use write_file to make changes directly.\n"
            "When asked to run code, use run_terminal.\n"
            "Always summarize what you did."
        ),
    ]
    if hist:
        parts.append(hist)
    if file_content:
        parts.append(f"CURRENT FILE:\n{file_content[:2000]}")
    return "\n\n".join(parts)


def get_gemini_client():
    global _gemini_client
    if _gemini_client:
        return _gemini_client
    try:
        from google import genai
        key = os.environ.get("GEMINI_API_KEY", "")
        if not key:
            return None
        _gemini_client = genai.Client(api_key=key)
        return _gemini_client
    except ImportError:
        return None


class GeminiAPIUnavailable(Exception):
    pass


def run_gemini_agent(prompt: str, system_prompt: str, model: str) -> str:
    try:
        from google.genai import types
    except ImportError:
        return "❌ google-genai kurulu değil.\nÇözüm: python -m pip install google-genai"

    client = get_gemini_client()
    if not client:
        return "❌ GEMINI_API_KEY bulunamadı.\nOrtam değişkenlerine GEMINI_API_KEY ekle, VS Code'u yeniden başlat."

    gemini_tools = [types.Tool(function_declarations=[
        types.FunctionDeclaration(name=t["name"], description=t["description"], parameters=t["parameters"])
        for t in TOOLS
    ])]

    config = types.GenerateContentConfig(
        system_instruction=system_prompt,
        tools=gemini_tools,
        tool_config=types.ToolConfig(
            function_calling_config=types.FunctionCallingConfig(mode="AUTO")
        )
    )

    messages = [{"role": "user", "parts": [{"text": prompt}]}]
    action_log = []

    for _ in range(10):
      for attempt in range(2):
        try:
            response = client.models.generate_content(
                model=model,
                contents=messages,
                config=config
            )
            break
        except Exception as e:
            err = str(e)
            if "API_KEY_INVALID" in err:
                return "❌ GEMINI_API_KEY geçersiz."
            if "503" in err or "UNAVAILABLE" in err or "quota" in err.lower():
                if attempt == 0:
                    time.sleep(5)
                    continue
                raise GeminiAPIUnavailable(err)
            return f"❌ Gemini hatası: {err}"

      candidate = response.candidates[0]
      has_fn = any(
          hasattr(p, "function_call") and p.function_call
          for p in candidate.content.parts
      )

      if not has_fn:
          text = "".join(
              p.text for p in candidate.content.parts
              if hasattr(p, "text") and p.text
          )
          if action_log:
              return "**Yapılan işlemler:**\n" + "\n".join(f"  {a}" for a in action_log) + f"\n\n{text.strip()}"
          return text.strip() or "Tamamlandı."

      assistant_parts = []
      tool_results = []

      for p in candidate.content.parts:
          if hasattr(p, "text") and p.text:
              assistant_parts.append({"text": p.text})
          if hasattr(p, "function_call") and p.function_call:
              fc = p.function_call
              args = dict(fc.args) if fc.args else {}
              result = dispatch_tool(fc.name, args)

              emoji = {"read_file": "📖", "write_file": "✏️", "run_terminal": "⚡"}.get(fc.name, "🔧")
              detail = args.get("file_path") or args.get("command") or fc.name
              action_log.append(f"{emoji} {fc.name}: {detail}")

              assistant_parts.append({"function_call": {"name": fc.name, "args": args}})
              tool_results.append({"function_response": {"name": fc.name, "response": {"result": result}}})

      messages.append({"role": "model", "parts": assistant_parts})
      messages.append({"role": "user", "parts": tool_results})

    return "⚠️ Agent 10 adımda tamamlayamadı."


def run_gemini_cli(prompt: str, model: str) -> str:
    env = {**os.environ, "PYTHONIOENCODING": "utf-8", "PYTHONUTF8": "1"}
    npm = str(Path.home() / "AppData" / "Roaming" / "npm")
    env["PATH"] = npm + os.pathsep + env.get("PATH", "")
    cmd = str(Path.home() / "AppData" / "Roaming" / "npm" / "gemini.cmd")
    if not Path(cmd).exists():
        return f"❌ Gemini CLI bulunamadı: {cmd}"

    result = subprocess.run(
        [cmd, "--model", model],
        input=prompt,
        cwd=str(SWARM_DIR),
        capture_output=True,
        text=True,
        timeout=120,
        env=env,
        encoding="utf-8",
        errors="replace",
        shell=False
    )
    return result.stdout.strip() or f"❌ CLI hatası: {result.stderr.strip()}"


def run_dispatch(prompt, file_name, file_path, file_content, selected_text, model_id, skill_id, history=None):
    entry = PROVIDER_MAP.get(model_id)
    if not entry:
        return f"⚠️ '{model_id}' tanınmıyor. Geçerli: {', '.join(PROVIDER_MAP)}"

    provider, model_name, fallback_id = entry
    sys_prompt = build_system_prompt(file_name, file_path, file_content, skill_id, history or [])

    if provider == "gemini-api":
        try:
            return run_gemini_agent(prompt, sys_prompt, model_name)
        except GeminiAPIUnavailable:
            if fallback_id:
                fb = PROVIDER_MAP[fallback_id]
                return "⚠️ API yoğun, CLI'ya geçildi.\n\n" + run_gemini_cli(
                    f"{sys_prompt}\n\nUSER: {prompt}",
                    fb[1]
                )
            return "❌ Gemini API kullanılamıyor."

    if provider == "gemini-cli":
        return run_gemini_cli(f"{sys_prompt}\n\nUSER: {prompt}", model_name)

    return "❌ Bilinmeyen provider."


def handle_single(raw: str) -> str:
    p = json.loads(raw)
    file_path = p.get("filePath", "")
    folder_path = p.get("folderPath", file_path)
    file_name = p.get("fileName", "unknown")
    file_content = p.get("fileContent", "")
    selected_text = p.get("selectedText", "")
    model_id = p.get("modelId", "gemini-flash-api")
    skill_id = p.get("skillId", "none")
    history = p.get("history", [])

    if file_content and file_path:
        _file_content_cache[file_path] = file_content
    elif not file_content and file_path in _file_content_cache:
        file_content = _file_content_cache[file_path]

    prompt = (
        p.get("prompt", "")
        .replace("\u201c", '"').replace("\u201d", '"')
        .replace("\u2018", "'").replace("\u2019", "'")
    )
    prompt = prompt.encode("utf-8", errors="ignore").decode("utf-8", errors="ignore")

    effective_path = folder_path or file_path

    try:
        return run_dispatch(
            prompt,
            file_name,
            effective_path,
            file_content,
            selected_text,
            model_id,
            skill_id,
            history
        )
    except subprocess.TimeoutExpired:
        return "⏱️ Zaman aşımı."
    except Exception as e:
        return f"Bridge error: {e}"


def run_persistent():
    get_gemini_client()
    for line in sys.stdin:
        line = line.strip()
        if not line:
            continue
        try:
            reply = handle_single(line)
        except Exception as e:
            reply = f"Bridge error: {e}"
        sys.stdout.write(reply + "<<END>>")
        sys.stdout.flush()


def run_once():
    raw = sys.stdin.read().strip()
    if not raw:
        print("No input received.", end="")
        return
    print(handle_single(raw), end="")


def main():
    if "--persistent" in sys.argv:
        run_persistent()
    else:
        run_once()


if __name__ == "__main__":
    main()
