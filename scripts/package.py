from pathlib import Path
from zipfile import ZipFile, ZIP_DEFLATED
import json
root = Path(__file__).resolve().parents[1]
version = json.loads((root / 'package.json').read_text())['version']
out = root / 'release' / f'captionlens-{version}.zip'
out.parent.mkdir(exist_ok=True)
required = {'manifest.json','sidepanel.html','options.html','offscreen.html','background.js','auto.js','embedded.js','icon128.png','INSTALL.md','THIRD_PARTY_NOTICES.md'}
with ZipFile(out, 'w', ZIP_DEFLATED) as z:
    for p in (root / 'dist').rglob('*'):
        relative = p.relative_to(root / 'dist')
        if p.is_file() and (relative.as_posix() in required or relative.parts[0] == 'assets'):
            z.write(p, relative)
with ZipFile(out) as z:
    assert z.testzip() is None
    assert required <= set(z.namelist())
print(out)
