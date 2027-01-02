# AskVibe rawInput wire keys — verified evidence (vibe-acp 3.2.3 and 3.2.10)

Date: 2027-01-01
Status: verified against source

## Problem

The AskVibe tool (ADR-0004) reads file paths from ACP `tool_call` updates'
`rawInput` payload for two purposes: the permission-dialog preview
(`permissionPreview`) and the changed-files list (`filesTouched`, via
`collectFilePath`). The wire key used by Vibe for the file path field had to
be verified against the actual vibe-acp source, not assumed.

## Verified against

- **vibe-acp 3.2.10** (uv tool install): citations below are package-relative to the installed Python 3.12 site-packages tree.
  (version confirmed by `vibe-acp --version` → `vibe-acp 3.2.10`)
- **vibe-acp 3.2.3** (uv archive cache): citations below are package-relative to the cached mistral_vibe-3.2.3 archive.
  (uv archive cache; `mistral_vibe-3.2.3.dist-info` present)

No live ACP integration run was performed; this note documents source-level
verification only.

## Evidence

### 1. ProtocolModel uses camelCase alias generation with serialize_by_alias

**File**: `vibe/app_server/_model.py` (lines 9-16, identical in both 3.2.3 and 3.2.10)

```python
class ProtocolModel(BaseModel):
    model_config = ConfigDict(
        alias_generator=to_camel,
        extra="forbid",
        populate_by_name=True,
        serialize_by_alias=True,
        defer_build=True,
    )
```

- `alias_generator=to_camel` converts Python snake_case field names to
  camelCase wire aliases (`file_path` → `filePath`).
- `serialize_by_alias=True` means `model_dump()` emits the alias
  (`filePath`) by default.
- `populate_by_name=True` means the model also accepts the Python field name
  (`file_path`) on validation.

### 2. FileReadEffectInput declares file_path as a ProtocolModel field

**File**: `vibe/app_server/_effect_models.py` (lines 108-113 in 3.2.10,
lines 108-113 in 3.2.3 — identical)

```python
class FileReadEffectInput(ProtocolModel):
    DEFAULT_LIMIT: ClassVar[int] = 2000

    file_path: str
    offset: int | None = None
    limit: int | None = DEFAULT_LIMIT
```

Because `FileReadEffectInput` extends `ProtocolModel`, the `file_path`
field gets the `filePath` camelCase alias from `to_camel`.

### 3. effect_input_json dumps by_alias=True

**File**: `vibe/app_server/_effect_models.py` (lines 443-447, identical in
both versions)

```python
def effect_input_json(detail: EffectDetail) -> JsonValue:
    value = detail.input
    if not isinstance(value, BaseModel):
        return value
    return cast(JsonValue, value.model_dump(mode="json", by_alias=True))
```

The explicit `by_alias=True` ensures the camelCase alias (`filePath`) is
used on the wire, not the Python field name (`file_path`).

### 4. rawInput in tool_call updates is populated from effect_input_json

**File**: `vibe/acp/session_updates.py`

- 3.2.10: lines 441, 470, 562 — `raw_input=effect_input_json(entry.detail)`
- 3.2.3: lines 387, 401, 438 — `raw_input=effect_input_json(entry.detail)`

The ACP `ToolCall` schema (`acp/schema.py`, line 5792 in 3.2.10) declares
`raw_input: Annotated[Optional[Any], Field(alias="rawInput")]`, so the
`rawInput` key on the wire carries the `effect_input_json` output — i.e.
the by-alias dump with `filePath` as the key.

## Conclusion

For `FileReadEffectInput` payloads sent by vibe-acp 3.2.3 and 3.2.10, the
wire key in `rawInput` is `filePath` (camelCase), not `file_path`.
The bridge's `extractFilePath` correctly reads `filePath` first and falls
back to `file_path` for robustness against other effect input types or
older/newer Vibe versions that might not use the same alias generation.

## Limits of this verification

- Source-level verification only; no live ACP session was run against either
  version.
- Only `FileReadEffectInput` was traced end-to-end. Other effect input types
  (`FileWriteEffectInput`, `FileEditEffectInput`, etc.) were not
  individually verified but share the same `ProtocolModel` base and
  `effect_input_json` code path.
- The `file_path` fallback in the bridge is defensive; no Vibe version was
  found that actually sends `file_path` on the wire for these effect inputs.
