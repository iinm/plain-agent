---
description: Create a commit message based on staged changes
---

Create a commit.

- Understand the staged changes: git ["-C", ".", "diff", "--staged"]
- Check the commit message format: git ["-C", ".", "log", "--no-merges", "--oneline", "-n", "10"]
- Create a concise and descriptive commit message that follows the project's commit convention.
- Create a commit: git ["-C", ".", "commit", "-m", "<commit message>"]
