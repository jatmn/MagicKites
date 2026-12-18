-- Admin → Settings → Runner sizes: named sizes and the built-in presets hidden
-- from size choices. Size displays match stored specs to these names, so
-- runners keep their recorded limits when a size is renamed or removed.
CREATE TABLE runner_size_settings (
    id INTEGER PRIMARY KEY CHECK (id = 1),
    revision INTEGER NOT NULL CHECK (revision >= 0),
    document TEXT NOT NULL CHECK (json_valid(document))
) STRICT;

INSERT INTO runner_size_settings VALUES (1, 0, '{"namedSizes":[],"hiddenPresets":[]}');
