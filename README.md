# radiators
Antenna Designs

## CSXCAD editor and simulator

[Open the editor](https://winject-wireless.github.io/radiators/csxcad/) · [User manual](https://winject-wireless.github.io/radiators/csxcad/help.html)

The manual covers geometry, materials, ports, parameters, sweeps, mesh setup, browser and remote simulation, result interpretation, diagnostics and troubleshooting. It is also available from the editor’s More menu.

## Remote simulation runner

On Linux or WSL2 with Docker and Python 3, clone this repository and run `./run-remote.sh`. The script creates private settings, builds/reuses the native openEMS image and starts the remote service. See [remote runner setup](docs/remote-runner.md) for editor connection, HTTPS and optional automatic startup.

## License

Copyright (C) 2026 winject-wireless

radiators is free software: you can redistribute it and/or modify it under the terms of the GNU General Public License as published by the Free Software Foundation, either version 3 of the License, or (at your option) any later version. It is distributed in the hope that it will be useful, but WITHOUT ANY WARRANTY; without even the implied warranty of MERCHANTABILITY or FITNESS FOR A PARTICULAR PURPOSE. See [LICENSE](LICENSE) for the full text.

SPDX-License-Identifier: `GPL-3.0-or-later`

Bundled and linked third-party components keep their own licenses.
