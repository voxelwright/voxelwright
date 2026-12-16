#!/bin/bash
# On a fresh Colab GPU machine. Each model gets its own environment over Colab's torch; Marigold V2 pins its own.
cd /content
nvidia-smi --query-gpu=name,memory.total --format=csv,noheader; free -g | sed -n 2p; df -h /content | tail -1
python -c "import torch;print('torch',torch.__version__)"
clone() { git clone -q "https://github.com/$1" "$2" && git -C "$2" checkout -q "$3"; echo "$2 $(git -C "$2" rev-parse HEAD)"; }
clone princeton-vl/WAFT-Stereo WAFT-Stereo main
clone facebookresearch/map-anything map-anything main
clone huawei-bayerlab/marigold-v2 marigold-v2 main
pip install -q uv peft timm einops yacs termcolor 2>&1 | tail -1
(uv venv -q --system-site-packages /content/ma && uv pip install -q -p /content/ma/bin/python -e map-anything > ma.log 2>&1; echo map-anything ready >> ready) &
(uv venv -q -p 3.10 /content/mg && uv pip install -q -p /content/mg/bin/python torch==2.10.0 torchvision==0.25.0 --index-url https://download.pytorch.org/whl/cu128 > mg.log 2>&1 \
  && uv pip install -q -p /content/mg/bin/python -e marigold-v2 >> mg.log 2>&1
 echo marigold environment ready >> ready
 cd marigold-v2 && HF_HUB_ENABLE_HF_TRANSFER=0 /content/mg/bin/python scripts/download_assets.py --skip-datasets > ../mg-get.log 2>&1; echo marigold weights ready >> ../ready) &
(hf download MemorySlices/WAFT-Stereo SynLarge/DAv2L-5.pth SynLarge/DAv2S-4.pth --local-dir /content/waft-weights > waft.log 2>&1; echo waft ready >> ready) &
wait
cat ready
