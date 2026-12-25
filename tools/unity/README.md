# Play Mode binding capture

Intake approves a validation command named `runtime-binding-capture`. The command runs in the Unity checkout. It should invoke the project's Play Mode driver through its normal gameplay entry point. Keep the driver in the approved project workflow and review its source with the command.

With the Implementer's Unity lease, run:

```bash
kepler-loop runtime-binding-capture TASK --round ROUND --token TOKEN
```

Kepler verifies the serialized source locator and sprite identity before starting the runner. It sets `KEPLER_RUNTIME_REQUEST` and `KEPLER_RUNTIME_OUTPUT` to absolute JSON paths. Read the request and reproduce each requested state. Jobs carry a binding ID, serialized target path, source locator, receiver locator and state check. A project's driver chooses the live root for the requested state and fixture. Use the normal loading path, execute the approved actions in order and wait for the approved ready condition. Use [RuntimeSpriteProbe.cs](RuntimeSpriteProbe.cs) in an Editor assembly to read the receiver once ready. Resolve fixture selection before probing when multiple copies of a prefab are active.

The output echoes `schema_version`, `task_id`, `round`, `run_id`, `mapping_sha256` and `checkout_fingerprint` from the request. Replace `jobs` with a `states` array. Each entry has the `state_check` that completed, an `observations` array, and optional `image` with a PNG path relative to the output directory and its SHA-256. Each observation contains `binding_id`, `target_path`, `source`, `destination` and `sprite` with `path`, `guid` and string `file_id` read from the live instance. Use `sprite: null` if the probe cannot resolve sprite identity. Return a nonzero exit code if the runner cannot reach an approved state, and describe the failure in the runner log.

Register the printed capture, log and screenshots as report evidence. Run `source-audit` to verify the prefab source field and captured receiver. The Controller records the capture digest under the active session, mapping and checkout. Re-run capture after the mapping or checkout changes.

## Probe fixture

Put both C# files in `Assets/Editor/` in a disposable project with the Image Conversion module enabled. The fixture enters Play Mode, imports and assigns a Sprite, verifies the live GUID and local fileID, then checks an unready state and an empty receiver.

```bash
Unity -batchmode -nographics -projectPath PROJECT \
  -executeMethod KeplerLoop.RuntimeSpriteProbeFixture.Run -logFile LOG
```

The fixture exits with code 0 and logs `Kepler Play Mode probe fixture passed.` when all checks pass.
