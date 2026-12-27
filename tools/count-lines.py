"""Physical source lines, including blanks/comments. Run from any directory."""
from pathlib import Path

root = Path(__file__).resolve().parents[1]
for area in ['v3/host', 'v3/worker', 'v3/cli', 'v3/shared', 'v1/gateway', 'v1/client-ts', 'v1/client-swift', 'v1/proto']:
    counts = {'source': 0, 'tests': 0, 'proto': 0}
    for path in (root / area).rglob('*'):
        if not path.is_file() or path.suffix not in {'.ts', '.swift', '.c', '.m', '.h', '.proto'}:
            continue
        if any(part in {'node_modules', '.build', 'dist', 'generated', 'Generated', 'gen'} for part in path.parts):
            continue
        kind = 'proto' if path.suffix == '.proto' else 'tests' if '.test.' in path.name or any(part in {'test', 'tests', 'Tests'} for part in path.parts) else 'source'
        counts[kind] += len(path.read_text().splitlines())
    print(area, counts)
