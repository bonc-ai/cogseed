# Input contract

The skill receives:

- `task_id` and `owner_context` (injected by the host; never guessed).
- The user's goal and any source material.
- Optional `deck.json`: `{ "title": string, "theme": "light"|"dark", "slides": [{ "title": string, "body": string, "kind": string }] }`.

If the audience, occasion, or page count is missing, ask before building. Do not invent user facts or evidence.
