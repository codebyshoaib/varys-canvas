#!/bin/sh
# Turns on this repository's pre-push check, for all its worktrees. Changes no git setting.
set -e
dir="$(git rev-parse --path-format=absolute --git-common-dir)/hooks"
hook="$dir/pre-push"
mark="# varys-canvas pre-push"
if [ -e "$hook" ] && ! grep -qF "$mark" "$hook"; then
  echo "There is a pre-push hook of your own at $hook. Add this to it:" >&2
  echo '  "$(git rev-parse --show-toplevel)/.githooks/pre-push" "$@" || exit 1' >&2
  exit 1
fi
mkdir -p "$dir"
cat > "$hook" <<'H'
#!/bin/sh
# varys-canvas pre-push (written by `make hooks`): runs the versioned hook of the branch at hand.
own="$(git rev-parse --show-toplevel)/.githooks/pre-push"
[ -x "$own" ] || { echo "pre-push: this branch has no .githooks/pre-push, so what it would make public can't be checked. Bring it up to date with main." >&2; exit 1; }
exec "$own" "$@"
H
chmod +x "$hook"
echo "pre-push check is on ($hook)"
global="$(git config core.hooksPath || true)"
if [ -n "$global" ]; then
  echo "core.hooksPath is $global: the check runs only if the pre-push there calls the repository's own hooks."
fi
