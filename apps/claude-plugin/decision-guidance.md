
## Verify or save a versioned decision

An automatic decision reference is a lookup hint. Call `read_decision` with its key and project ID before relying on it. Check the current version and state. If the decision was replaced or revoked, discard the earlier choice and use an active replacement only if it applies to the task. A matching note or memory does not override a current versioned decision.

Use `read_decision_history` only for historical choices. To declare, replace, or revoke a choice, require explicit authorization for the key, content or transition, and project in the current visible turn. Check the connected server's tool schema. Read the current decision in that project first, then pass its version as `expected_version`. Use version 0 only to create a new key. Verify the returned project, key, version, and state. On conflict or an uncertain receipt, reread and reconcile before any retry.
