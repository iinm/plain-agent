# See docs/memory.md for the file used by later sessions.
case "$1" in
  preview) cat notes/shared-note.txt ;;
  remember) cat notes/shared-note.txt > agent-state/memory.md ;;
esac
