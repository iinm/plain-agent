# Auto-Approval Pattern DSL

`autoApproval.patterns` entries use a small pattern DSL. This page describes the pattern language; see the [Auto-Approval section of the README](../README.md#auto-approval) for how patterns are applied.

Each entry matches when its `toolName` pattern and its `input` pattern (if given) match the tool use. Entries are evaluated top-to-bottom and the first matching entry decides the action; if no entry matches, `defaultAction` applies. Keys in the tool input that the `input` pattern does not mention are ignored.

## Patterns

A pattern is a JSON value. The following forms are supported:

- `"foo"`: matches the string value `"foo"`
- `null`: matches nothing
- `[...]`: matches an array whose elements match position by position. Extra elements in the value are ignored, so `["git", "status"]` matches `["git", "status", "--short"]`
- `{ "key": pattern, ... }`: matches an object when every key in the pattern matches the value. Extra keys in the value are ignored
- other primitives (numbers, booleans): match nothing

## Operators

An operator must be an object with a single key from the list below. Any other object is treated as a plain object pattern.

- `{ "$regex": "abc" }` (the operand must be a string; loading fails otherwise): matches string values that contain a match for the regular expression; non-string values do not match. Use `^` and `$` to match the whole string
- `{ "$not": pattern }`: matches when `pattern` does not match
- `{ "$some": pattern }`: matches an array that has at least one element matching `pattern`; non-array values do not match
- `{ "$every": pattern }`: matches an array when every element matches `pattern`. An empty array matches; non-array values do not match
- `{ "$and": [patterns] }`: matches when every pattern matches the value. An empty list matches any value, including `undefined`
- `{ "$or": [patterns] }`: matches when at least one pattern matches the value. An empty list matches nothing
- `{ "$count": { "of": pattern, "max": n } }`: matches an array when more than `n` elements match `pattern`; non-array values do not match. `of` is required and `max` must be a non-negative integer; loading fails otherwise. Unknown keys are ignored
- `{ "$env": "NAME" }`: replaced with the value of the environment variable when the config is loaded. `$env` can appear anywhere in the config, not only inside patterns. Loading fails if the variable is not defined or the name is not a string

`$and` and `$or` must be given an array of patterns; loading fails otherwise. Operators can be nested arbitrarily because their operands are evaluated recursively.

## Notes

- `null` matches nothing, so `{ "$not": null }` matches any value.
- `$some`, `$every`, and `$count` match only arrays. Wrapping one in `$not` therefore also matches non-array values, including missing keys. To match arrays whose elements all fail to match `pattern` without matching non-arrays, use `{ "$every": { "$not": pattern } }`.
- `$some`, `$every`, and `$count` inspect every element of the array and ignore position. For `exec_command`, `args` contains every token after the executable name, including options, option values, and the subcommand. To constrain tokens by position, use an array pattern. To reject repeated occurrences, wrap `$count` in `$not`.
- The predefined rules live in [`config/config.predefined.json`](../config/config.predefined.json); your own `autoApproval.patterns` are evaluated before them.

## Example

Allow `git -C DIR switch ...` only:

```json
{
  "autoApproval": {
    "patterns": [
      {
        "toolName": "exec_command",
        "input": {
          "command": "git",
          "args": {
            "$and": [
              ["-C", { "$regex": "." }, "switch"],
              {
                "$every": {
                  "$or": [
                    "-C", "-c", "-d", "--create", "--detach",
                    "--guess", "--no-guess", "--ignore-other-worktrees",
                    "--recurse-submodules", "--quiet", "--verbose", "-q",
                    "-v", "-t", "--no-track", { "$regex": "^--track(=|$)" },
                    { "$regex": "^[^-]" }
                  ]
                }
              },
              { "$not": { "$count": { "of": "-C", "max": 1 } } }
            ]
          }
        },
        "action": "allow"
      }
    ]
  }
}
```

- `["-C", { "$regex": "." }, "switch"]` pins the leading tokens, so the rule only applies to `git -C DIR switch`. `git switch -C branch` does not match because its first token is not `-C`.
- Array patterns ignore extra elements, so the array pattern alone would also match `git -C DIR switch -C OTHER`.
- `$every` with `$or` allows only the listed tokens; any other option (e.g. `--force`) does not match, so the entry does not apply.
- `{ "$not": { "$count": { "of": "-C", "max": 1 } } }` rejects a second `-C`, which for `switch` means `--force-create`.
