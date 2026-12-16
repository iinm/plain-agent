from pathlib import Path

print(Path(__file__).with_name("notes.txt").read_text())
