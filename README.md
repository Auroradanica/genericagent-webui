# GenericAgent Web UI

A lightweight Flask + Socket.IO web frontend for [GenericAgent](https://github.com/lsdefine/GenericAgent).

This repository is an **overlay frontend**: it does not replace GenericAgent and it is not a standalone agent runtime. It installs a modern Web UI into an existing GenericAgent checkout.

## Features

- Browser-based chat UI
- Multi-session conversations
- Streaming responses via Socket.IO
- LLM list and switching support
- History restore support
- Autonomous mode toggle endpoint
- Optional desktop window launcher via pywebview

## Requirements

- Python 3.10+
- A working GenericAgent checkout
- `flask`
- `flask-socketio`
- `pywebview` for desktop window mode

## Installation

First clone GenericAgent:

```bash
git clone https://github.com/lsdefine/GenericAgent.git
cd GenericAgent
```

Clone this Web UI overlay inside the GenericAgent directory:

```bash
git clone https://github.com/YOUR_NAME/genericagent-webui.git .webui
```

Install the frontend files into GenericAgent:

```bash
python .webui/scripts/install_into_genericagent.py
```

Install dependencies:

```bash
pip install flask flask-socketio pywebview
```

Configure your LLM API key as usual for GenericAgent:

```bash
copy mykey_template.py mykey.py
```

Then edit `mykey.py`.

## Usage

Desktop window launcher:

```bash
python launch_web.pyw
```

Browser mode:

```bash
python frontends/webapp.py
```

Desktop mode directly:

```bash
python frontends/webapp.py --desktop
```

The browser UI is available at:

```text
http://localhost:5244
```

## Update

Inside your GenericAgent checkout:

```bash
cd .webui
git pull
cd ..
python .webui/scripts/install_into_genericagent.py
```

The installer backs up overwritten files with a timestamped `.bak-YYYYMMDD-HHMMSS` suffix.

## Repository layout

```text
launch_web.pyw                 # Desktop launcher for the Web UI
frontends/webapp.py            # Flask + Socket.IO backend
frontends/web/index.html       # Web frontend HTML
frontends/web/app.js           # Web frontend JavaScript
frontends/web/style.css        # Web frontend styles
scripts/install_into_genericagent.py
scripts/check_env.py
```

## Notes

This UI imports GenericAgent runtime modules such as `agentmain`, `chatapp_common`, and `continue_cmd`, so it must run from a GenericAgent root after installation.

## License

MIT. Portions are adapted from GenericAgent launcher/frontend patterns. GenericAgent is also licensed under MIT.
