# Dependency check

- Date: 2026-12-05
- Type: generic
- Worth an automatic dependency check: yes
- Reason: Tauri app with npm and Cargo dependencies; monthly grouped check

Monthly, one grouped pull request per ecosystem. The PR runs the tests and the leak check; red never merges.
Deliberate pins (Paper API, Minecraft versions) are excluded. Downloaded test jars are checked by scripts/check-test-jars.sh.
