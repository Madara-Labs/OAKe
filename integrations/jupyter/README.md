# OAKe for JupyterLab, Jupyter Notebook & Google Colab

Zero-dependency Python integration (`stdlib` only) for scientists, data scientists, and university researchers.

## Quick Start

```python
import sys
sys.path.append("/path/to/OAKe/integrations/jupyter")

%load_ext oake_magic

# Pure-Python canonical fingerprinting (works without the native CLI installed)
%oake hash analysis.ipynb --canon ipynb-cells/v1
%oake hash dataset.csv

# Capture a signed + timestamped proof (requires the native `oake` CLI on PATH or OAKE_BIN)
%oake capture analysis.ipynb --source jupyter

# Verify a proof bundle offline
%oake verify .oake/proofs/<entry_id>.oake.zip --file analysis.ipynb --offline
```

## Python API

```python
import oake_magic

digest = oake_magic.canonicalize_and_hash("analysis.ipynb", canon="ipynb-cells/v1")
meta = oake_magic.inspect_bundle(".oake/proofs/01J....oake.zip")
result = oake_magic.verify(".oake/proofs/01J....oake.zip", original_file="analysis.ipynb")
```
