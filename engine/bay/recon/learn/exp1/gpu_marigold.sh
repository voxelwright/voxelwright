#!/bin/bash
# Marigold V2 on a Colab GPU with 20 GB or more: the front's own colour, then normals and depth, for every `pin` picture.
cd /content
nvidia-smi --query-gpu=name,memory.total --format=csv,noheader; free -g | sed -n 2p
[ -d marigold-v2 ] || git clone -q https://github.com/huawei-bayerlab/marigold-v2
echo marigold-v2 $(git -C marigold-v2 rev-parse HEAD)
pip install -q uv 2>&1 | tail -1
if [ ! -f mg.ok ]; then
  uv venv -q -p 3.10 mg && uv pip install -q -p mg/bin/python torch==2.10.0 torchvision==0.25.0 --index-url https://download.pytorch.org/whl/cu128 \
    && uv pip install -q -p mg/bin/python -e marigold-v2 && touch mg.ok
fi &
python - <<'P' &
from huggingface_hub import snapshot_download as get
a = '/content/marigold-v2/assets/checkpoints'
get('Qwen/Qwen-Image-Edit-2509', local_dir=f'{a}/Qwen-Image-Edit-2509', ignore_patterns=['text_encoder/*', '*.md'], max_workers=16)
get('huawei-bayerlab/marigold-v2-0', local_dir=f'{a}/Marigold-V2', max_workers=8,
    allow_patterns=['albedo/*', 'normals/*', 'depth/Log-stage2/*', 'qwen_text_embeddings/*albedo*', 'qwen_text_embeddings/*normals*', 'qwen_text_embeddings/*depth_realimg512*'])
P
wait
du -sh marigold-v2/assets/checkpoints/*
mkdir -p pins && for d in pack/*/pin; do n=$(basename $(dirname $d)); mkdir -p pins/$n && cp $d/*.jpg pins/$n/; done
cd marigold-v2
for m in albedo normals depth; do
  date; PYTORCH_CUDA_ALLOC_CONF=expandable_segments:True /content/mg/bin/python scripts/infer.py --modality $m --image_dir /content/pins --output_dir /content/out/marigold-$m
done
date; echo finished
