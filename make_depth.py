"""可选：用 Depth Anything V2 给图片生成深度图（唯一的“预处理器”环节）。

用法：
    pip install torch transformers pillow
    python make_depth.py 输入.png [输出.png]

不运行本脚本也可以：任何来源的灰度深度图（白=近、黑=远）都能直接在网页工具里用。
"""
import sys

def main():
    if len(sys.argv) < 2:
        print(__doc__)
        sys.exit(1)
    src = sys.argv[1]
    dst = sys.argv[2] if len(sys.argv) > 2 else src.rsplit(".", 1)[0] + "-depth.png"

    try:
        from PIL import Image
        from transformers import pipeline
    except ImportError:
        print("缺少依赖，请先执行：pip install torch transformers pillow")
        sys.exit(1)

    pipe = pipeline("depth-estimation", model="depth-anything/Depth-Anything-V2-Small-hf")
    image = Image.open(src).convert("RGB")
    depth = pipe(image)["depth"]  # PIL 灰度图，亮=近
    depth.save(dst)
    print("已保存深度图：", dst)

if __name__ == "__main__":
    main()
