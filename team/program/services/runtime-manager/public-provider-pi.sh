#!/bin/sh
# The real executable is supplied and pinned by the installation owner.
exec /provider-pi --no-tools --no-extensions --no-skills --no-prompt-templates --no-themes --no-context-files "$@"
