/* 深度贴花工具：深度图 -> 位移网格 -> 投影贴花 -> 导出 PNG
 * 纯算法实现（three.js r128 UMD），深度图由外部预处理器生成。 */
/* global THREE */

(function () {
  'use strict';

  // ---------- 状态 ----------
  const state = {
    img: null,          // 底图 Image/Canvas
    imgName: 'image',
    imgW: 0,
    imgH: 0,
    depthImg: null,     // 深度图 Image/Canvas
    strength: 120,
    gridRes: 256,
    blur: 1,
    detail: 0,
    invert: false,
    normalize: true,
    flatten: 0,
    shade: false,
    contour: false,
    wire: false,
    showDepth: false,
    compare: false,
    decals: [],         // {tex, aspect, cx, cy, twist, width, projDepth, normal, obj}
    sel: -1,
    eraseMode: false,
    handMode: false,
    eraseSize: 20,
  };

  // ---------- 场景 ----------
  const wrap = document.getElementById('canvasWrap');

  // 失败原因不要静默：贴一张明确的错误提示在画布上
  window.showFatal = function (msg) {
    const el = document.createElement('div');
    el.style.cssText = 'position:absolute;inset:0;display:flex;align-items:center;justify-content:center;text-align:center;padding:40px;background:#1a1a20;color:#ff9a9a;font-size:15px;line-height:1.9;z-index:10;white-space:pre-wrap';
    el.textContent = msg;
    wrap.appendChild(el);
  };
  window.addEventListener('error', (ev) => {
    if (window.__fatalShown) return;
    window.__fatalShown = true;
    window.showFatal('脚本出错：' + (ev.message || ev.error));
  });
  window.addEventListener('unhandledrejection', (ev) => {
    if (window.__fatalShown) return;
    window.__fatalShown = true;
    window.showFatal('运行出错：' + (ev.reason && ev.reason.message ? ev.reason.message : ev.reason));
  });

  let renderer;
  try {
    renderer = new THREE.WebGLRenderer({ antialias: true, alpha: true });
  } catch (e) {
    window.showFatal('创建 WebGL 渲染器失败：' + e.message);
    return;
  }
  if (!renderer.getContext()) {
    window.showFatal('WebGL 上下文创建失败。请检查浏览器硬件加速设置。');
    return;
  }
  renderer.domElement.addEventListener('webglcontextlost', (ev) => {
    ev.preventDefault();
    window.showFatal('WebGL 上下文丢失（多为显存不足或驱动重置）。刷新页面可恢复。');
  });
  renderer.outputEncoding = THREE.sRGBEncoding;
  renderer.setPixelRatio(window.devicePixelRatio);
  wrap.appendChild(renderer.domElement);

  const scene = new THREE.Scene();
  scene.background = new THREE.Color(0x16161c);

  const camera = new THREE.OrthographicCamera(-1, 1, 1, -1, -100000, 100000);
  camera.position.set(0, 0, 10000);
  camera.up.set(0, 1, 0);

  const orbit = new THREE.OrbitControls(camera, renderer.domElement);
  orbit.mouseButtons = { LEFT: null, MIDDLE: THREE.MOUSE.PAN, RIGHT: THREE.MOUSE.ROTATE };
  orbit.enableDamping = true;

  const ambLight = new THREE.HemisphereLight(0xffffff, 0x445566, 0.55);
  const dirLight = new THREE.DirectionalLight(0xffffff, 0.5);
  dirLight.position.set(0.3, 0.5, 1);
  ambLight.visible = dirLight.visible = false;
  scene.add(ambLight, dirLight);

  let baseMesh = null;
  let baseMatBasic = null;
  let baseMatLambert = null;
  let wireMesh = null;
  let contourMesh = null;
  let flatMesh = null;
  const flatScene = new THREE.Scene();
  const flatMat = new THREE.MeshBasicMaterial();
  const wireMat = new THREE.LineBasicMaterial({
    color: 0x39d98a, transparent: true, opacity: 0.5,
    polygonOffset: true, polygonOffsetFactor: -2, polygonOffsetUnits: -4,
  });
  const contourMat = new THREE.LineBasicMaterial({
    color: 0xffb454, transparent: true, opacity: 0.55,
    polygonOffset: true, polygonOffsetFactor: -2, polygonOffsetUnits: -4,
  });
  const ringMesh = new THREE.Mesh(
    new THREE.RingGeometry(0.97, 1, 64),
    new THREE.MeshBasicMaterial({ color: 0xffcc44, side: THREE.DoubleSide, depthTest: false, transparent: true, opacity: 0.9 })
  );
  ringMesh.renderOrder = 999;
  ringMesh.visible = false;
  scene.add(ringMesh);

  const raycaster = new THREE.Raycaster();
  const ndc = new THREE.Vector2();

  // ---------- 工具 ----------
  const $ = (id) => document.getElementById(id);
  const status = (msg) => { $('status').textContent = msg; };

  function loadImageFile(file) {
    return new Promise((resolve, reject) => {
      const url = URL.createObjectURL(file);
      const im = new Image();
      im.onload = () => resolve(im);
      im.onerror = reject;
      im.src = url;
    });
  }

  function imageToCanvas(im, w, h) {
    const c = document.createElement('canvas');
    c.width = Math.max(1, w);
    c.height = Math.max(1, h);
    c.getContext('2d').drawImage(im, 0, 0, c.width, c.height);
    return c;
  }

  function canvasTexture(source, srgb) {
    // 超过显卡最大纹理尺寸的图先降采样，否则纹理上传失败会变成黑图
    const maxT = (renderer.capabilities && renderer.capabilities.maxTextureSize) || 4096;
    let src = source;
    const sw = source.naturalWidth || source.width;
    const sh = source.naturalHeight || source.height;
    if (sw > maxT || sh > maxT) {
      const k = maxT / Math.max(sw, sh);
      const c = document.createElement('canvas');
      c.width = Math.max(1, Math.round(sw * k));
      c.height = Math.max(1, Math.round(sh * k));
      c.getContext('2d').drawImage(source, 0, 0, c.width, c.height);
      src = c;
    }
    const tex = new THREE.CanvasTexture(src);
    tex.minFilter = THREE.LinearFilter;
    tex.magFilter = THREE.LinearFilter;
    if (srgb) tex.encoding = THREE.sRGBEncoding;
    return tex;
  }

  // ---------- 底图 / 深度 ----------
  function setBaseImage(image, name) {
    state.img = image;
    state.imgName = name || 'image';
    state.imgW = image.naturalWidth || image.width;
    state.imgH = image.naturalHeight || image.height;
    // 浮雕强度按图像尺寸自动定标（约短边的 22%），否则大图上看不出起伏
    state.strength = Math.max(40, Math.min(600, Math.round(Math.min(state.imgW, state.imgH) * 0.22)));
    $('sldStrength').value = state.strength;
    $('valStrength').textContent = state.strength;
    $('dropTip').style.display = 'none';
    try { buildMesh(); } catch (err) { document.title = 'build err: ' + err.message; throw err; }
    status('图片已载入 ' + state.imgW + '×' + state.imgH + '，浮雕强度自动设为 ' + state.strength + ' px' +
      (state.depthImg ? '' : '，请用按钮 2 打开对应的深度图'));
  }

  function setDepthImage(image) {
    state.depthImg = image;
    if (!state.img) { status('先打开图片，再打开深度图'); return; }
    try { buildMesh(); } catch (err) { document.title = 'depth err: ' + err.message; throw err; }
  }

  // ---------- 网格 ----------
  let gridInfo = null; // { segX, segY, dw, dh, geo, zField, lx, ly }

  // 双线性采样高度场（图像坐标）
  function sampleZField(x, y) {
    if (!gridInfo) return 0;
    const { segX, segY, dw, zField } = gridInfo;
    const W = state.imgW, H = state.imgH;
    let gx = (x + W / 2) / W * segX;
    let gy = (H / 2 - y) / H * segY;
    gx = Math.max(0, Math.min(segX - 1e-6, gx));
    gy = Math.max(0, Math.min(segY - 1e-6, gy));
    const ix = Math.floor(gx), iy = Math.floor(gy);
    const fx = gx - ix, fy = gy - iy;
    const a = zField[iy * dw + ix], b = zField[iy * dw + ix + 1];
    const c = zField[(iy + 1) * dw + ix], d = zField[(iy + 1) * dw + ix + 1];
    return (a * (1 - fx) + b * fx) * (1 - fy) + (c * (1 - fx) + d * fx) * fy;
  }

  // ---------- 网格拓扑 ----------
  // 先按图像坐标铺规则栅格，再让顶点沿深度梯度/等深线方向重排，
  // 使经纬线跟着表面的走向走（四边形连接关系保持规则，便于贴花与拾取）。
  // 规则晶格（图像坐标）。经纬网要真正沿表面走，需要先解出
  // 「梯度处处为 1 的坐标场」再重排，见 README；这里保持规则栅格。
  function buildLattice(segX, segY) {
    const W = state.imgW, H = state.imgH;
    const stride = segX + 1;
    const n = stride * (segY + 1);
    const lx = new Float32Array(n), ly = new Float32Array(n);
    for (let iy = 0; iy <= segY; iy++) {
      for (let ix = 0; ix <= segX; ix++) {
        const vi = iy * stride + ix;
        lx[vi] = -W / 2 + ix * W / segX;
        ly[vi] = H / 2 - iy * H / segY;
      }
    }
    return { x: lx, y: ly, maxShift: 0 };
  }

  function buildGeometry(segX, segY, dw, zField, lat) {
    const stride = segX + 1;
    const n = stride * (segY + 1);
    const pos = new Float32Array(n * 3);
    const uv = new Float32Array(n * 2);
    for (let iy = 0; iy <= segY; iy++) {
      for (let ix = 0; ix <= segX; ix++) {
        const vi = iy * stride + ix;
        pos[vi * 3] = lat.x[vi];
        pos[vi * 3 + 1] = lat.y[vi];
        pos[vi * 3 + 2] = 0;
        // UV 取顶点在图像上的实际位置：结构线可以跟着表面走，底图不跟着扭
        uv[vi * 2] = (lat.x[vi] + state.imgW / 2) / state.imgW;
        uv[vi * 2 + 1] = (lat.y[vi] + state.imgH / 2) / state.imgH;
      }
    }
    const idx = new Uint32Array(segX * segY * 6);
    let k = 0;
    for (let iy = 0; iy < segY; iy++) {
      for (let ix = 0; ix < segX; ix++) {
        const a = iy * stride + ix, b = a + 1, c = a + stride, e = c + 1;
        idx[k++] = a; idx[k++] = c; idx[k++] = b;
        idx[k++] = b; idx[k++] = c; idx[k++] = e;
      }
    }
    const geo = new THREE.BufferGeometry();
    geo.setAttribute('position', new THREE.BufferAttribute(pos, 3));
    geo.setAttribute('uv', new THREE.BufferAttribute(uv, 2));
    geo.setIndex(new THREE.BufferAttribute(idx, 1));
    geo.computeVertexNormals();
    return geo;
  }

  // 写入顶点位置（z 直接取高度场）并重算法线
  function updatePositions() {
    if (!gridInfo) return;
    const { geo, lx, ly } = gridInfo;
    const pos = geo.attributes.position;
    for (let vi = 0; vi < pos.count; vi++) {
      pos.setXYZ(vi, lx[vi], ly[vi], sampleZField(lx[vi], ly[vi]));
    }
    pos.needsUpdate = true;
    geo.computeVertexNormals();
  }

  // 世界坐标处的表面高度
  function sampleZ(x, y) {
    return sampleZField(x, y);
  }

  // 贴形渔网：u = 沿轮廓弧长，v = 到轮廓的距离（BFS）。
  // 两族的等值线就是围着身体走的两组线，全部落在表面上。
  function buildWireGeo() {
    const { segX, segY, dw, zField } = gridInfo;
    const W = state.imgW, H = state.imgH;
    const stride = segX + 1;
    const n = stride * (segY + 1);
    const out = [];
    let zlo = Infinity, zhi = -Infinity;
    for (let i = 0; i < n; i++) {
      if (zField[i] < zlo) zlo = zField[i];
      if (zField[i] > zhi) zhi = zField[i];
    }
    if (zhi - zlo < 1) return new THREE.BufferGeometry();

    const cut = zlo + (zhi - zlo) * 0.2;
    const body = new Uint8Array(n);
    for (let i = 0; i < n; i++) body[i] = zField[i] > cut ? 1 : 0;

    // 边界像素
    const edge = new Uint8Array(n);
    for (let iy = 1; iy < segY; iy++) {
      for (let ix = 1; ix < segX; ix++) {
        const vi = iy * stride + ix;
        if (!body[vi]) continue;
        if (!body[vi - 1] || !body[vi + 1] || !body[vi - stride] || !body[vi + stride]) edge[vi] = 1;
      }
    }

    // 顺 8 邻域走出边界环（取最长环）
    const seen = new Uint8Array(n);
    let bestLoop = [];
    for (let i = 0; i < n; i++) {
      if (!edge[i] || seen[i]) continue;
      const loop = [];
      let cur = i;
      seen[cur] = 1;
      loop.push(cur);
      for (let step = 0; step < n; step++) {
        const iy = (cur / stride) | 0, ix = cur % stride;
        let nxt = -1;
        for (let dy = -1; dy <= 1 && nxt < 0; dy++) {
          for (let dx = -1; dx <= 1; dx++) {
            if (!dx && !dy) continue;
            const jy = iy + dy, jx = ix + dx;
            if (jy < 0 || jy > segY || jx < 0 || jx > segX) continue;
            const ni = jy * stride + jx;
            if (edge[ni] && !seen[ni]) { nxt = ni; break; }
          }
        }
        if (nxt < 0) break;
        seen[nxt] = 1;
        loop.push(nxt);
        cur = nxt;
      }
      if (loop.length > bestLoop.length) bestLoop = loop;
    }
    if (bestLoop.length < 8) return new THREE.BufferGeometry();

    // u：弧长比例（边界上固定），内部调和插值
    const u = new Float32Array(n);
    const ku = new Uint8Array(n);
    let total = 0;
    for (let k = 1; k < bestLoop.length; k++) {
      const a = bestLoop[k - 1], b = bestLoop[k];
      const ax = a % stride, ay = (a / stride) | 0, bx = b % stride, by = (b / stride) | 0;
      total += Math.hypot(bx - ax, by - ay);
    }
    total = Math.max(total, 1);
    let acc = 0;
    for (let k = 0; k < bestLoop.length; k++) {
      if (k) {
        const a = bestLoop[k - 1], b = bestLoop[k];
        acc += Math.hypot((b % stride) - (a % stride), ((b / stride) | 0) - ((a / stride) | 0));
      }
      u[bestLoop[k]] = acc / total;
      ku[bestLoop[k]] = 1;
    }
    const ITER = 320;
    for (let it = 0; it < ITER; it++) {
      for (let iy = 1; iy < segY; iy++) {
        for (let ix = 1; ix < segX; ix++) {
          const vi = iy * stride + ix;
          if (!body[vi] || ku[vi]) continue;
          let sum = 0, cnt = 0;
          if (body[vi - 1]) { sum += u[vi - 1]; cnt++; }
          if (body[vi + 1]) { sum += u[vi + 1]; cnt++; }
          if (body[vi - stride]) { sum += u[vi - stride]; cnt++; }
          if (body[vi + stride]) { sum += u[vi + stride]; cnt++; }
          if (cnt) u[vi] = sum / cnt;
        }
      }
    }

    // v：到轮廓的 BFS 距离
    const dist = new Int32Array(n).fill(-1);
    const queue = [];
    for (let i = 0; i < n; i++) if (edge[i]) { dist[i] = 0; queue.push(i); }
    let maxDist = 1;
    for (let head = 0; head < queue.length; head++) {
      const vi = queue[head];
      const iy = (vi / stride) | 0, ix = vi % stride;
      const nb = [vi - 1, vi + 1, vi - stride, vi + stride];
      for (let k = 0; k < 4; k++) {
        const ni = nb[k];
        if (ni < 0 || ni >= n) continue;
        if (k === 0 && ix === 0) continue;
        if (k === 1 && ix === segX) continue;
        if (!body[ni] || dist[ni] >= 0) continue;
        dist[ni] = dist[vi] + 1;
        if (dist[ni] > maxDist) maxDist = dist[ni];
        queue.push(ni);
      }
    }

    const pushPt = (x, y) => out.push(x, y, sampleZField(x, y) + 0.15);
    // 等值线：marching squares（只取四点都有效的格子）
    const iso = (field, valid, levels) => {
      for (let li = 0; li < levels.length; li++) {
        const lv = levels[li];
        for (let iy = 0; iy < segY; iy++) {
          for (let ix = 0; ix < segX; ix++) {
            const a = iy * stride + ix, b = a + 1, c = a + stride, e = c + 1;
            if (!valid[a] || !valid[b] || !valid[c] || !valid[e]) continue;
            const v00 = field[a], v10 = field[b], v11 = field[e], v01 = field[c];
            const x0 = -W / 2 + ix * W / segX, x1 = x0 + W / segX;
            const y0 = H / 2 - iy * H / segY, y1 = y0 - H / segY;
            const pts = [];
            const ed = (ax, ay, va, bx, by, vb) => {
              if ((va < lv) !== (vb < lv)) {
                const t = (lv - va) / (vb - va);
                pts.push(ax + (bx - ax) * t, ay + (by - ay) * t);
              }
            };
            ed(x0, y0, v00, x1, y0, v10);
            ed(x1, y0, v10, x1, y1, v11);
            ed(x1, y1, v11, x0, y1, v01);
            ed(x0, y1, v01, x0, y0, v00);
            if (pts.length === 4) { pushPt(pts[0], pts[1]); pushPt(pts[2], pts[3]); }
            else if (pts.length === 8) {
              pushPt(pts[0], pts[1]); pushPt(pts[2], pts[3]);
              pushPt(pts[4], pts[5]); pushPt(pts[6], pts[7]);
            }
          }
        }
      }
    };

    const uLevels = [], vLevels = [];
    for (let k = 1; k < 20; k++) uLevels.push(k / 20);
    for (let k = 1; k < 16; k++) vLevels.push((k / 16) * 0.95);
    const vField = new Float32Array(n);
    for (let i = 0; i < n; i++) vField[i] = dist[i] >= 0 ? dist[i] / maxDist : 0;

    const vValid = new Uint8Array(n);
    for (let i = 0; i < n; i++) vValid[i] = body[i] && dist[i] >= 0 ? 1 : 0;
    iso(u, body, uLevels);
    iso(vField, vValid, vLevels);

    const g = new THREE.BufferGeometry();
    g.setAttribute('position', new THREE.Float32BufferAttribute(out, 3));
    return g;
  }

  // 等深线（amber）：marching squares，28 级
  function buildContourGeo() {
    const { segX, segY, dw, zField } = gridInfo;
    const W = state.imgW, H = state.imgH;
    let zlo = Infinity, zhi = -Infinity;
    for (let i = 0; i < zField.length; i++) {
      if (zField[i] < zlo) zlo = zField[i];
      if (zField[i] > zhi) zhi = zField[i];
    }
    const out = [];
    const LEVELS = 28;
    if (zhi - zlo > 1) {
      for (let k = 1; k < LEVELS; k++) {
        const lv = zlo + (zhi - zlo) * (k + 0.5) / LEVELS;
        for (let iy = 0; iy < segY; iy++) {
          const y0 = H / 2 - iy * H / segY, y1 = y0 - H / segY;
          for (let ix = 0; ix < segX; ix++) {
            const x0 = -W / 2 + ix * W / segX, x1 = x0 + W / segX;
            const a = iy * dw + ix, b = a + 1, c = a + dw, e = c + 1;
            const v00 = zField[a], v10 = zField[b], v01 = zField[c], v11 = zField[e];
            const pts = [];
            const edge = (ax, ay, va, bx, by, vb) => {
              if ((va < lv) !== (vb < lv)) {
                const t = (lv - va) / (vb - va);
                pts.push(ax + (bx - ax) * t, ay + (by - ay) * t);
              }
            };
            edge(x0, y0, v00, x1, y0, v10);
            edge(x1, y0, v10, x1, y1, v11);
            edge(x1, y1, v11, x0, y1, v01);
            edge(x0, y1, v01, x0, y0, v00);
            if (pts.length === 4) out.push(pts[0], pts[1], lv + 0.15, pts[2], pts[3], lv + 0.15);
            else if (pts.length === 8) {
              out.push(pts[0], pts[1], lv + 0.15, pts[2], pts[3], lv + 0.15);
              out.push(pts[4], pts[5], lv + 0.15, pts[6], pts[7], lv + 0.15);
            }
          }
        }
      }
    }
    const g = new THREE.BufferGeometry();
    g.setAttribute('position', new THREE.Float32BufferAttribute(out, 3));
    return g;
  }

  function buildMesh() {
    if (!state.img) return;
    const W = state.imgW, H = state.imgH;

    const long = Math.max(W, H);
    const segX = Math.max(2, Math.round(state.gridRes * W / long));
    const segY = Math.max(2, Math.round(state.gridRes * H / long));
    const dw = segX + 1, dh = segY + 1;

    // 采样深度到网格分辨率（带平滑）
    let depthData = null;
    let depthCanvas = null;
    if (state.depthImg) {
      const c = document.createElement('canvas');
      c.width = dw; c.height = dh;
      depthCanvas = c;
      const ctx = c.getContext('2d', { willReadFrequently: true });
      ctx.fillStyle = '#000';
      ctx.fillRect(0, 0, dw, dh);
      if (state.blur > 0) ctx.filter = 'blur(' + state.blur + 'px)';
      ctx.drawImage(state.depthImg, 0, 0, dw, dh);
      depthData = ctx.getImageData(0, 0, dw, dh).data;

      // 深度归一化：按 1%/99% 百分位拉伸，用满 0-255 对比度
      if (state.normalize) {
        const hist = new Uint32Array(256);
        for (let i = 0; i < depthData.length; i += 4) hist[depthData[i]]++;
        const total = dw * dh;
        let lo = 0, hi = 255, acc = 0;
        for (let v = 0; v < 256; v++) { acc += hist[v]; if (acc >= total * 0.01) { lo = v; break; } }
        acc = 0;
        for (let v = 255; v >= 0; v--) { acc += hist[v]; if (acc >= total * 0.01) { hi = v; break; } }
        if (hi - lo > 16) {
          const k = 255 / (hi - lo);
          for (let i = 0; i < depthData.length; i += 4) {
            depthData[i] = Math.max(0, Math.min(255, (depthData[i] - lo) * k));
          }
        }
      }

      // 大形压平：减去大尺度低频分量，消除「整体枕头」感，让局部截面弧度显出来
      if (state.flatten > 0) {
        const fc = document.createElement('canvas');
        fc.width = dw; fc.height = dh;
        const fctx = fc.getContext('2d', { willReadFrequently: true });
        fctx.filter = 'blur(' + Math.max(8, Math.round(dw / 8)) + 'px)';
        fctx.drawImage(depthCanvas, 0, 0);
        const fd = fctx.getImageData(0, 0, dw, dh).data;
        let mean = 0;
        for (let i = 0; i < fd.length; i += 4) mean += fd[i];
        mean /= (fd.length / 4);
        for (let i = 0; i < depthData.length; i += 4) {
          const v = depthData[i] - state.flatten * (fd[i] - mean);
          depthData[i] = Math.max(0, Math.min(255, v));
        }
      }

      // 曲率增强：反锐化掩模，放大肢体截面等中高频形状，补偿深度图过于平滑
      if (state.detail > 0) {
        const bc = document.createElement('canvas');
        bc.width = dw; bc.height = dh;
        const bctx = bc.getContext('2d', { willReadFrequently: true });
        bctx.filter = 'blur(' + Math.max(3, Math.round(dw / 24)) + 'px)';
        bctx.drawImage(depthCanvas, 0, 0);
        const bd = bctx.getImageData(0, 0, dw, dh).data;
        for (let i = 0; i < depthData.length; i += 4) {
          const v = depthData[i] + state.detail * (depthData[i] - bd[i]);
          depthData[i] = Math.max(0, Math.min(255, v));
        }
      }
    }

    const zField = new Float32Array(dw * dh);
    for (let iy = 0; iy < dh; iy++) {
      for (let ix = 0; ix < dw; ix++) {
        const vi = iy * dw + ix;
        let z = 0;
        if (depthData) {
          let v = depthData[(iy * dw + ix) * 4] / 255; // 取 R 通道（灰度图）
          if (state.invert) v = 1 - v;
          z = v * state.strength;
        }
        zField[vi] = z;
      }
    }

    const lat = buildLattice(segX, segY);
    const geo = buildGeometry(segX, segY, dw, zField, lat);

    if (baseMesh) {
      scene.remove(baseMesh);
      baseMesh.geometry.dispose();
    }
    if (!baseMatBasic) {
      baseMatBasic = new THREE.MeshBasicMaterial();
      baseMatLambert = new THREE.MeshLambertMaterial();
    }
    const tex = canvasTexture(state.img, true);
    baseMatBasic.map = tex;
    baseMatLambert.map = tex;
    baseMatBasic.needsUpdate = baseMatLambert.needsUpdate = true;

    baseMesh = new THREE.Mesh(geo, state.shade ? baseMatLambert : baseMatBasic);
    scene.add(baseMesh);
    gridInfo = { segX, segY, dw, dh, geo, zField, lx: lat.x, ly: lat.y, maxShift: lat.maxShift || 0 };

    if (wireMesh) { scene.remove(wireMesh); wireMesh.geometry.dispose(); }
    let wireGeo;
    try { wireGeo = buildWireGeo(); } catch (err) { document.title = 'wire err: ' + err.message; wireGeo = new THREE.BufferGeometry(); }
    wireMesh = new THREE.LineSegments(wireGeo, wireMat);
    wireMesh.visible = state.wire;
    scene.add(wireMesh);

    if (contourMesh) { scene.remove(contourMesh); contourMesh.geometry.dispose(); }
    contourMesh = new THREE.LineSegments(buildContourGeo(), contourMat);
    contourMesh.visible = state.contour;
    scene.add(contourMesh);
    updatePositions();

    if (flatMesh) { flatScene.remove(flatMesh); flatMesh.geometry.dispose(); }
    flatMesh = new THREE.Mesh(new THREE.PlaneGeometry(W, H, 1, 1), flatMat);
    flatScene.add(flatMesh);
    flatMat.map = tex;
    flatMat.needsUpdate = true;

    const depthTex = state.depthImg ? canvasTexture(state.depthImg, true) : null;
    baseMatBasic.map = state.showDepth && depthTex ? depthTex : tex;
    baseMatLambert.map = baseMatBasic.map;
    baseMatBasic.needsUpdate = baseMatLambert.needsUpdate = true;

    fitCamera(false);
    rebuildAllDecals();
    renderer.render(scene, camera);
    $('btnExport').disabled = false;
    let zlo = Infinity, zhi = -Infinity;
    for (let i = 0; i < zField.length; i++) {
      if (zField[i] < zlo) zlo = zField[i];
      if (zField[i] > zhi) zhi = zField[i];
    }
    const range = state.depthImg
      ? '，高度 ' + Math.round(zlo) + '–' + Math.round(zhi) + ' px'
      : '，网格是平的';
    status('网格已生成（' + segX + '×' + segY + '）' + range + '。右键拖动可看浮雕。');
  }

  function fitCamera(keepView) {
    const cw = wrap.clientWidth, ch = wrap.clientHeight;
    renderer.setSize(cw, ch);
    const W = state.imgW || 1, H = state.imgH || 1;
    const margin = 1.06;
    const aspect = (state.compare ? cw / 2 : cw) / ch, planeAspect = W / H;
    let halfW, halfH;
    if (aspect > planeAspect) { halfH = H / 2 * margin; halfW = halfH * aspect; }
    else { halfW = W / 2 * margin; halfH = halfW / aspect; }
    camera.left = -halfW; camera.right = halfW;
    camera.top = halfH; camera.bottom = -halfH;
    camera.updateProjectionMatrix();
    if (!keepView) {
      camera.position.set(0, 0, 10000);
      camera.up.set(0, 1, 0);
      orbit.target.set(0, 0, 0);
      camera.zoom = 1;
      camera.updateProjectionMatrix();
      orbit.update();
    }
  }

  window.addEventListener('resize', () => fitCamera(true));

  // ---------- 贴花 ----------
  function surfaceAt(x, y) {
    // 从正前方沿 -z 发射线，取 (x,y) 处的表面点与法线
    if (!baseMesh) return null;
    raycaster.set(new THREE.Vector3(x, y, 100000), new THREE.Vector3(0, 0, -1));
    const hits = raycaster.intersectObject(baseMesh);
    if (!hits.length) return null;
    return { point: hits[0].point.clone(), normal: hits[0].face.normal.clone() };
  }

  function buildDecal(d) {
    if (d.locked) return;
    if (d.obj) { scene.remove(d.obj); d.obj.geometry.dispose(); d.obj = null; }
    const cx = d.bx, cy = d.by;
    const surf = surfaceAt(cx, cy);
    if (surf) d.normal = surf.normal;
    if (!d.normal) return;

    const q = new THREE.Quaternion().setFromUnitVectors(new THREE.Vector3(0, 0, 1), d.normal);
    const qt = new THREE.Quaternion().setFromAxisAngle(d.normal, d.twist);
    q.premultiply(qt);
    const euler = new THREE.Euler().setFromQuaternion(q);

    const size = new THREE.Vector3(d.width, d.width * d.aspect, d.projDepth);
    const center = new THREE.Vector3(cx, cy, surf ? surf.point.z : 0);

    // 自适应投影盒：采样图案足迹内的表面高度，保证盒子盖住校准后的起伏，
    // 否则抬高/压低的表面会被盒子裁掉，图案只贴到一半
    if (surf) {
      const n = d.normal;
      const ex = new THREE.Vector3(1, 0, 0).applyQuaternion(q);
      const ey = new THREE.Vector3(0, 1, 0).applyQuaternion(q);
      const hw = Math.abs(ex.x) * size.x / 2 + Math.abs(ey.x) * size.y / 2;
      const hh = Math.abs(ex.y) * size.x / 2 + Math.abs(ey.y) * size.y / 2;
      let tmin = 0, tmax = 0;
      const S = 8;
      for (let j = 0; j <= S; j++) {
        for (let i = 0; i <= S; i++) {
          const x = cx + (i / S - 0.5) * 2 * hw;
          const y = cy + (j / S - 0.5) * 2 * hh;
          const t = (x - center.x) * n.x + (y - center.y) * n.y + (sampleZ(x, y) - center.z) * n.z;
          if (t < tmin) tmin = t;
          if (t > tmax) tmax = t;
        }
      }
      const needed = tmax - tmin + 24;
      if (needed > size.z) {
        size.z = needed;
        center.addScaledVector(n, (tmin + tmax) / 2);
      }
    }

    // 只取贴花附近的网格局部做投影，避免每次遍历全部三角形
    const proxy = regionMesh(cx, cy, Math.max(size.x, size.y) * 0.75 + 2);
    if (!proxy) return;
    const geo = new THREE.DecalGeometry(proxy, center, euler, size);
    proxy.geometry.dispose();

    // 弧长包裹：把贴花 UV 从投影距离改成沿表面的弧长，
    // 否则投影轴与视线平行时图案退化成平面贴图，看不出曲面弯曲
    if (d.wrap > 0 && surf) applyArcLengthUV(geo, center, q, size, d.wrap);

    const mat = new THREE.MeshBasicMaterial({
      map: d.tex, transparent: true, opacity: d.opacity, depthWrite: false,
      polygonOffset: true, polygonOffsetFactor: -4, polygonOffsetUnits: -4,
    });
    // 弧长模式下 UV 可能超出 [0,1]（弧长 > 投影距离），越界部分不显示
    mat.onBeforeCompile = (shader) => {
      shader.fragmentShader = shader.fragmentShader.replace(
        '#include <map_fragment>',
        'if (vUv.x < 0.0 || vUv.x > 1.0 || vUv.y < 0.0 || vUv.y > 1.0) discard;\n#include <map_fragment>'
      );
    };
    d.obj = new THREE.Mesh(geo, mat);
    d.obj.renderOrder = 10 + state.decals.indexOf(d);
    scene.add(d.obj);
  }

  // 在投影空间的规则格点上求表面高度，沿 u/v 方向积分弧长，
  // 再把贴花顶点的 UV 从投影坐标映射为弧长坐标（amount 为混合比例）
  function applyArcLengthUV(geo, center, quat, size, amount) {
    const N = 48, nw = N + 1;
    const ex = new THREE.Vector3(1, 0, 0).applyQuaternion(quat);
    const ey = new THREE.Vector3(0, 1, 0).applyQuaternion(quat);
    const ez = new THREE.Vector3(0, 0, 1).applyQuaternion(quat);
    const w = new Float32Array(nw * nw);
    const valid = new Uint8Array(nw * nw);
    const R = Math.max(state.strength, 1) * 2 + 200;
    const STEPS = 64;

    for (let j = 0; j < nw; j++) {
      for (let i = 0; i < nw; i++) {
        const u = (i / N - 0.5) * size.x;
        const v = (j / N - 0.5) * size.y;
        const ox = center.x + u * ex.x + v * ey.x;
        const oy = center.y + u * ex.y + v * ey.y;
        const oz = center.z + u * ex.z + v * ey.z;
        const g = (t) => oz + t * ez.z - sampleZ(ox + t * ez.x, oy + t * ez.y);
        let prevT = -R, prevG = g(prevT);
        let bestT = 0, bestAbs = Infinity;
        for (let k = 1; k <= STEPS; k++) {
          const t = -R + 2 * R * k / STEPS;
          const gg = g(t);
          if (prevG * gg <= 0 && (prevG !== 0 || gg !== 0)) {
            let lo = prevT, hi = t;
            for (let it = 0; it < 24; it++) {
              const mid = (lo + hi) / 2;
              if (g(lo) * g(mid) <= 0) hi = mid; else lo = mid;
            }
            const root = (lo + hi) / 2;
            if (Math.abs(root) < bestAbs) { bestAbs = Math.abs(root); bestT = root; }
          }
          prevT = t; prevG = gg;
        }
        const idx = j * nw + i;
        if (bestAbs < Infinity) { w[idx] = bestT; valid[idx] = 1; }
      }
    }

    const su = new Float32Array(nw * nw);
    const sv = new Float32Array(nw * nw);
    const du = size.x / N, dv = size.y / N;
    for (let j = 0; j < nw; j++) {
      let s = 0;
      for (let i = 1; i < nw; i++) {
        const a = j * nw + i - 1, b = a + 1;
        s += Math.hypot(du, valid[a] && valid[b] ? w[b] - w[a] : 0);
        su[b] = s;
      }
      const c = su[j * nw + N / 2];
      for (let i = 0; i < nw; i++) su[j * nw + i] -= c;
    }
    for (let i = 0; i < nw; i++) {
      let s = 0;
      for (let j = 1; j < nw; j++) {
        const a = (j - 1) * nw + i, b = j * nw + i;
        s += Math.hypot(dv, valid[a] && valid[b] ? w[b] - w[a] : 0);
        sv[b] = s;
      }
      const c = sv[N / 2 * nw + i];
      for (let j = 0; j < nw; j++) sv[j * nw + i] -= c;
    }

    const inv = new THREE.Matrix4().makeRotationFromQuaternion(quat).setPosition(center).invert();
    const pos = geo.attributes.position, uv = geo.attributes.uv;
    const p = new THREE.Vector3();
    const lookup = (field, u, v) => {
      let fi = (u / size.x + 0.5) * N, fj = (v / size.y + 0.5) * N;
      fi = Math.max(0, Math.min(N - 1e-6, fi));
      fj = Math.max(0, Math.min(N - 1e-6, fj));
      const i = Math.floor(fi), j = Math.floor(fj);
      const fx = fi - i, fy = fj - j;
      const a = field[j * nw + i], b = field[j * nw + i + 1];
      const c = field[(j + 1) * nw + i], d = field[(j + 1) * nw + i + 1];
      return (a * (1 - fx) + b * fx) * (1 - fy) + (c * (1 - fx) + d * fx) * fy;
    };
    for (let k = 0; k < pos.count; k++) {
      p.fromBufferAttribute(pos, k).applyMatrix4(inv);
      const uc = p.x + (lookup(su, p.x, p.y) - p.x) * amount;
      const vc = p.y + (lookup(sv, p.x, p.y) - p.y) * amount;
      uv.setXY(k, 0.5 + uc / size.x, 0.5 + vc / size.y);
    }
    uv.needsUpdate = true;
  }

  // 从主网格抽取以 (cx,cy) 为中心、半径 r 的局部区域，生成临时非索引网格
  function regionMesh(cx, cy, r) {
    if (!gridInfo) return null;
    const { segX, segY, dw, geo } = gridInfo;
    const W = state.imgW, H = state.imgH;
    const pos = geo.attributes.position, norm = geo.attributes.normal;

    // 顶点被形变场/走向重排移动过，索引范围按最大位移外扩若干格
    const margin = 3 + (gridInfo.maxShift || 0) / Math.max(W / segX, 1);
    const rr = r + margin * (W / segX);
    const ix0 = Math.max(0, Math.floor((cx - rr + W / 2) / W * segX));
    const ix1 = Math.min(segX - 1, Math.ceil((cx + rr + W / 2) / W * segX));
    const iy0 = Math.max(0, Math.floor((H / 2 - (cy + rr)) / H * segY));
    const iy1 = Math.min(segY - 1, Math.ceil((H / 2 - (cy - rr)) / H * segY));
    if (ix1 < ix0 || iy1 < iy0) return null;

    const positions = [], normals = [];
    const v = new THREE.Vector3(), n = new THREE.Vector3();
    function pushVertex(vi) {
      v.fromBufferAttribute(pos, vi);
      n.fromBufferAttribute(norm, vi);
      positions.push(v.x, v.y, v.z);
      normals.push(n.x, n.y, n.z);
    }
    for (let iy = iy0; iy <= iy1; iy++) {
      for (let ix = ix0; ix <= ix1; ix++) {
        const a = iy * dw + ix, b = a + 1, c = a + dw, e = c + 1;
        // PlaneGeometry 索引顺序：(a, c, b) (b, c, e)
        pushVertex(a); pushVertex(c); pushVertex(b);
        pushVertex(b); pushVertex(c); pushVertex(e);
      }
    }
    const g = new THREE.BufferGeometry();
    g.setAttribute('position', new THREE.Float32BufferAttribute(positions, 3));
    g.setAttribute('normal', new THREE.Float32BufferAttribute(normals, 3));
    const m = new THREE.Mesh(g);
    m.updateMatrixWorld();
    return m;
  }

  function addDecal(srcCanvas, aspect, bx, by) {
    pushHistory();
    // 复制一份到私有画布：橡皮擦直接改这份像素，反复重建贴花也不会丢
    const canvas = document.createElement('canvas');
    canvas.width = srcCanvas.width;
    canvas.height = srcCanvas.height;
    const ctx = canvas.getContext('2d');
    ctx.drawImage(srcCanvas, 0, 0);
    const d = {
      tex: canvasTexture(canvas, true), canvas, ctx, aspect,
      bx, by,
      opacity: 1,
      twist: 0,
      wrap: 1,
      width: Math.min(state.imgW * 0.3, 400),
      projDepth: Math.max(state.strength * 1.2, 80),
      normal: null, obj: null,
      locked: false,
    };
    state.decals.push(d);
    state.sel = state.decals.length - 1;
    buildDecal(d);
    refreshDecalList();
    syncPanel();
  }

  function rebuildAllDecals() {
    state.decals.forEach((d) => { if (!d.locked) { d.normal = null; buildDecal(d); } });
  }

  function refreshDecalList() {
    const list = $('decalList');
    list.innerHTML = '';
    state.decals.forEach((d, i) => {
      const el = document.createElement('div');
      el.textContent = '图案 ' + (i + 1) + (d.locked ? '（已固定）' : '') + (i === state.sel ? ' ·选中' : '');
      if (i === state.sel) el.className = 'sel';
      el.onclick = () => { state.sel = i; refreshDecalList(); syncPanel(); };
      list.appendChild(el);
    });
  }

  function selectedDecal() {
    return state.sel >= 0 && state.sel < state.decals.length ? state.decals[state.sel] : null;
  }

  function syncPanel() {
    const d = selectedDecal();
    const dis = !d;
    ['sldSize', 'sldRot', 'sldWrap', 'sldProj', 'sldOpacity', 'btnDelDecal', 'btnAddDecal'].forEach((id) => { $(id).disabled = dis; });
    if (d) {
      $('sldSize').value = d.width;
      $('sldRot').value = Math.round(d.twist * 180 / Math.PI);
      $('sldWrap').value = Math.round(d.wrap * 100);
      $('sldProj').value = d.projDepth;
      $('valSize').textContent = Math.round(d.width);
      $('valRot').textContent = Math.round(d.twist * 180 / Math.PI) + '°';
      $('valWrap').textContent = Math.round(d.wrap * 100) + '%';
      $('valProj').textContent = Math.round(d.projDepth);
      $('sldOpacity').value = Math.round((d.opacity != null ? d.opacity : 1) * 100);
      $('valOpacity').textContent = Math.round((d.opacity != null ? d.opacity : 1) * 100) + '%';
    }
  }

  // 橡皮擦：按命中点的 UV 擦掉图案画布上的像素（擦成透明）
  function eraseSeg(d, uvA, uvB) {
    if (!d.ctx) return;
    const w = d.canvas.width, h = d.canvas.height;
    const ctx = d.ctx;
    const ax = uvA.x * w, ay = (1 - uvA.y) * h;
    const bx = uvB.x * w, by = (1 - uvB.y) * h;
    ctx.globalCompositeOperation = 'destination-out';
    ctx.lineWidth = state.eraseSize * 2;
    ctx.lineCap = 'round';
    ctx.lineJoin = 'round';
    ctx.beginPath();
    ctx.moveTo(ax, ay);
    ctx.lineTo(bx, by);
    ctx.stroke();
    ctx.globalCompositeOperation = 'source-over';
    d.tex.needsUpdate = true;
  }

  function eraseAt(d, uvh) {
    if (!d.ctx) return;
    const w = d.canvas.width, h = d.canvas.height;
    const ctx = d.ctx;
    ctx.globalCompositeOperation = 'destination-out';
    ctx.beginPath();
    ctx.arc(uvh.x * w, (1 - uvh.y) * h, state.eraseSize, 0, Math.PI * 2);
    ctx.fill();
    ctx.globalCompositeOperation = 'source-over';
    d.tex.needsUpdate = true;
  }

  // 光标下的图案（任意），用于橡皮
  function decalUnder(e) {
    const rect = renderer.domElement.getBoundingClientRect();
    ndc.x = ((e.clientX - rect.left) / rect.width) * 2 - 1;
    ndc.y = -((e.clientY - rect.top) / rect.height) * 2 + 1;
    raycaster.setFromCamera(ndc, camera);
    const objs = state.decals.filter((d) => d.obj).map((d) => d.obj);
    const hits = raycaster.intersectObjects(objs, false);
    if (!hits.length) return null;
    // 选中的图案优先，避免重叠时总擦到最上面那张
    const sel = selectedDecal();
    if (sel && sel.obj) {
      const own = hits.find((h) => h.object === sel.obj);
      if (own) return { d: sel, uv: own.uv };
    }
    const d = state.decals.find((x) => x.obj === hits[0].object);
    return d ? { d, uv: hits[0].uv } : null;
  }

  // ---------- 撤销 ----------
  const history = [];
  function cloneCanvas(src) {
    const c = document.createElement('canvas');
    c.width = src.width; c.height = src.height;
    c.getContext('2d').drawImage(src, 0, 0);
    return c;
  }
  function pushHistory() {
    history.push({
      sel: state.sel,
      decals: state.decals.map((d) => ({
        bx: d.bx, by: d.by, width: d.width, twist: d.twist, wrap: d.wrap,
        projDepth: d.projDepth, opacity: d.opacity, aspect: d.aspect,
        locked: d.locked, canvas: cloneCanvas(d.canvas),
      })),
    });
    if (history.length > 20) history.shift();
  }
  let lastHistPush = 0;
  function pushHistoryThrottled() {
    const now = performance.now();
    if (now - lastHistPush > 400) { pushHistory(); lastHistPush = now; }
  }
  function undo() {
    const snap = history.pop();
    if (!snap) { status('没有可撤销的操作'); return; }
    state.decals.forEach((d) => { if (d.obj) { scene.remove(d.obj); d.obj.geometry.dispose(); } });
    state.decals = snap.decals.map((x) => {
      const canvas = cloneCanvas(x.canvas);
      return {
        tex: canvasTexture(canvas, true), canvas, ctx: canvas.getContext('2d'),
        aspect: x.aspect, bx: x.bx, by: x.by, opacity: x.opacity,
        twist: x.twist, wrap: x.wrap, width: x.width, projDepth: x.projDepth,
        locked: x.locked, normal: null, obj: null,
      };
    });
    state.sel = Math.min(snap.sel, state.decals.length - 1);
    if (snap.img) {
      state.img = snap.img;
      state.imgName = snap.imgName || state.imgName;
      buildMesh();
    }
    // 重建时临时忽略锁定，否则恢复出来的图案不会生成几何
    state.decals.forEach((d) => {
      const lk = d.locked;
      d.locked = false;
      d.normal = null;
      buildDecal(d);
      d.locked = lk;
    });
    refreshDecalList(); syncPanel();
    status('已撤销');
  }
  document.addEventListener('keydown', (e) => {
    if ((e.ctrlKey || e.metaKey) && !e.shiftKey && (e.key === 'z' || e.key === 'Z')) {
      e.preventDefault();
      undo();
    }
  });

  // ---------- 指针交互 ----------
  let dragging = false;
  let erasing = false;
  let lastErase = null; // {d, uv}
  let decalRefreshTimer = null;
  let lastDecalBuild = 0;

  function pointerToPlane(e) {
    const rect = renderer.domElement.getBoundingClientRect();
    let rx = e.clientX - rect.left, rw = rect.width;
    if (state.compare) {
      if (rx < rw / 2) return null; // 左半是原图对照，不交互
      rx -= rw / 2; rw /= 2;
    }
    ndc.x = (rx / rw) * 2 - 1;
    ndc.y = -((e.clientY - rect.top) / rect.height) * 2 + 1;
    raycaster.setFromCamera(ndc, camera);
    const hits = raycaster.intersectObject(baseMesh);
    return hits.length ? hits[0].point : null;
  }



  renderer.domElement.addEventListener('pointerdown', (e) => {
    if (e.button !== 0 || !baseMesh || state.handMode) return;
    if (state.eraseMode) {
      const hit = decalUnder(e);
      if (hit) {
        state.sel = state.decals.indexOf(hit.d);
        refreshDecalList();
        pushHistory();
        erasing = true;
        lastErase = { d: hit.d, uv: hit.uv };
        renderer.domElement.setPointerCapture(e.pointerId);
        eraseAt(hit.d, hit.uv);
      } else {
        status('橡皮擦：要把光标放到图案上再擦');
      }
      return;
    }
    const p = pointerToPlane(e);
    if (!p) return;
    const d = selectedDecal();
    if (!d) return;
    if (d.locked) { status('这个图案已固定；先「解锁选中」再改'); return; }
    pushHistory();
    dragging = true;
    renderer.domElement.setPointerCapture(e.pointerId);
    d.bx = p.x; d.by = p.y;
    buildDecal(d);
  });

  const eraseCursorEl = document.getElementById('eraseCursor');

  function updateEraseCursor(e) {
    if (!state.eraseMode) { eraseCursorEl.style.display = 'none'; return; }
    const rect = renderer.domElement.getBoundingClientRect();
    const hit = decalUnder(e);
    let rpx = 12;
    if (hit) {
      const pxPerWorld = renderer.domElement.clientHeight * camera.zoom /
        Math.max(1e-6, camera.top - camera.bottom);
      rpx = state.eraseSize * (hit.d.width * pxPerWorld) / Math.max(1, hit.d.canvas.width);
    }
    eraseCursorEl.style.display = 'block';
    eraseCursorEl.style.width = eraseCursorEl.style.height = (rpx * 2) + 'px';
    eraseCursorEl.style.left = (e.clientX - rect.left - rpx) + 'px';
    eraseCursorEl.style.top = (e.clientY - rect.top - rpx) + 'px';
  }

  renderer.domElement.addEventListener('pointermove', (e) => {
    updateEraseCursor(e);
    if (state.handMode) return;
    if (erasing) {
      const hit = decalUnder(e);
      if (hit) {
        if (lastErase && lastErase.d === hit.d) eraseSeg(hit.d, lastErase.uv, hit.uv);
        else eraseAt(hit.d, hit.uv);
        lastErase = { d: hit.d, uv: hit.uv };
      }
      return;
    }
    if (!dragging) return;
    const d = selectedDecal();
    if (!d) return;
    const p = pointerToPlane(e);
    if (!p) return;
    d.bx = p.x; d.by = p.y;
    const now = performance.now();
    if (now - lastDecalBuild > 60) { lastDecalBuild = now; buildDecal(d); }
  });

  renderer.domElement.addEventListener('pointerup', (e) => {
    erasing = false;
    lastErase = null;
    if (dragging) {
      const d = selectedDecal();
      if (d) buildDecal(d);
    }
    dragging = false;
    try { renderer.domElement.releasePointerCapture(e.pointerId); } catch (_) {}
  });

  // 把当前底图 + 贴花渲染成一张画布（隐藏辅助线，始终用原图纹理）
  function renderFlattened() {
    const W = state.imgW, H = state.imgH;
    const rt = new THREE.WebGLRenderTarget(W, H);
    rt.texture.encoding = THREE.sRGBEncoding;
    const cam = new THREE.OrthographicCamera(-W / 2, W / 2, H / 2, -H / 2, -100000, 100000);
    cam.position.set(0, 0, 10000);
    cam.up.set(0, 1, 0);
    cam.lookAt(0, 0, 0);

    const oldBg = scene.background;
    const wireVis = wireMesh && wireMesh.visible;
    const contourVis = contourMesh && contourMesh.visible;
    const ringVis = ringMesh.visible;
    const curMat = baseMesh.material;
    const prevMap = curMat.map;
    scene.background = null;
    if (wireMesh) wireMesh.visible = false;
    if (contourMesh) contourMesh.visible = false;
    ringMesh.visible = false;
    curMat.map = flatMat.map;
    curMat.needsUpdate = true;
    renderer.setRenderTarget(rt);
    renderer.setClearColor(0x000000, 0);
    renderer.clear();
    renderer.render(scene, cam);
    const buf = new Uint8Array(W * H * 4);
    renderer.readRenderTargetPixels(rt, 0, 0, W, H, buf);
    renderer.setRenderTarget(null);
    scene.background = oldBg;
    if (wireMesh) wireMesh.visible = wireVis;
    if (contourMesh) contourMesh.visible = contourVis;
    ringMesh.visible = ringVis;
    curMat.map = prevMap;
    curMat.needsUpdate = true;
    rt.dispose();

    const c = document.createElement('canvas');
    c.width = W; c.height = H;
    const ctx = c.getContext('2d');
    const imgData = ctx.createImageData(W, H);
    for (let y = 0; y < H; y++) {
      const src = (H - 1 - y) * W * 4;
      imgData.data.set(buf.subarray(src, src + W * 4), y * W * 4);
    }
    ctx.putImageData(imgData, 0, 0);
    return c;
  }

  // ---------- 导出 ----------
  function exportPNG() {
    if (!baseMesh) return;
    const W = state.imgW, H = state.imgH;
    const c = renderFlattened();
    c.toBlob((blob) => {
      const a = document.createElement('a');
      a.href = URL.createObjectURL(blob);
      a.download = state.imgName.replace(/\.[^.]+$/, '') + '-贴图成品.png';
      a.click();
      URL.revokeObjectURL(a.href);
    });
    status('已导出 ' + W + '×' + H + ' PNG');
  }

  // ---------- 演示 ----------
  function loadDemo() {
    // 底图：带柔和明暗的“布料”
    const W = 768, H = 768;
    const c = document.createElement('canvas');
    c.width = W; c.height = H;
    const ctx = c.getContext('2d');
    ctx.fillStyle = '#3b4a63';
    ctx.fillRect(0, 0, W, H);
    let g = ctx.createRadialGradient(W * 0.4, H * 0.35, 40, W * 0.4, H * 0.35, 420);
    g.addColorStop(0, '#8fa8cf'); g.addColorStop(1, '#3b4a63');
    ctx.fillStyle = g;
    ctx.beginPath(); ctx.ellipse(W * 0.42, H * 0.42, 300, 340, 0.2, 0, 7); ctx.fill();
    g = ctx.createRadialGradient(W * 0.72, H * 0.7, 20, W * 0.72, H * 0.7, 260);
    g.addColorStop(0, '#a9bede'); g.addColorStop(1, 'rgba(59,74,99,0)');
    ctx.fillStyle = g;
    ctx.beginPath(); ctx.ellipse(W * 0.72, H * 0.7, 200, 230, -0.3, 0, 7); ctx.fill();

    // 深度图：两个鼓包 + 一道褶皱
    const dc = document.createElement('canvas');
    dc.width = W; dc.height = H;
    const dctx = dc.getContext('2d');
    dctx.fillStyle = '#000'; dctx.fillRect(0, 0, W, H);
    g = dctx.createRadialGradient(W * 0.42, H * 0.42, 10, W * 0.42, H * 0.42, 300);
    g.addColorStop(0, '#fff'); g.addColorStop(1, '#000');
    dctx.fillStyle = g;
    dctx.beginPath(); dctx.ellipse(W * 0.42, H * 0.42, 280, 320, 0.2, 0, 7); dctx.fill();
    g = dctx.createRadialGradient(W * 0.72, H * 0.7, 5, W * 0.72, H * 0.7, 200);
    g.addColorStop(0, '#ddd'); g.addColorStop(1, '#000');
    dctx.fillStyle = g;
    dctx.beginPath(); dctx.ellipse(W * 0.72, H * 0.7, 180, 210, -0.3, 0, 7); dctx.fill();

    // 图案：透明底星星 + 文字
    const pc = document.createElement('canvas');
    pc.width = 256; pc.height = 256;
    const pctx = pc.getContext('2d');
    pctx.translate(128, 108);
    pctx.fillStyle = '#ffd34d';
    pctx.strokeStyle = '#b3392e'; pctx.lineWidth = 8;
    pctx.beginPath();
    for (let i = 0; i < 10; i++) {
      const r = i % 2 ? 36 : 84;
      const a = -Math.PI / 2 + i * Math.PI / 5;
      pctx[i ? 'lineTo' : 'moveTo'](Math.cos(a) * r, Math.sin(a) * r);
    }
    pctx.closePath(); pctx.fill(); pctx.stroke();
    pctx.setTransform(1, 0, 0, 1, 0, 0);
    pctx.fillStyle = '#fff';
    pctx.font = 'bold 40px sans-serif';
    pctx.textAlign = 'center';
    pctx.fillText('LOGO', 128, 232);

    setBaseImage(c, 'demo.png');
    setDepthImage(dc);
    addDecal(imageToCanvas(pc, pc.width, pc.height), 1, 0, 0);
    status('演示已载入：左键拖动星星，右键旋转视角看贴合效果');
  }

  // ---------- UI 绑定 ----------
  $('btnOpenImage').onclick = () => $('fileImage').click();
  $('btnOpenDepth').onclick = () => $('fileDepth').click();
  $('btnOpenDecal').onclick = () => $('fileDecal').click();
  $('btnDemo').onclick = loadDemo;
  $('btnExport').onclick = exportPNG;
  $('btnFront').onclick = () => fitCamera(false);
  $('btnOblique').onclick = () => {
    const r = 10000, th = 0.72, ph = 1.28;
    camera.position.set(
      r * Math.sin(ph) * Math.sin(th),
      r * Math.cos(ph),
      r * Math.sin(ph) * Math.cos(th)
    );
    camera.up.set(0, 1, 0);
    orbit.target.set(0, 0, 0);
    camera.zoom = 1;
    camera.updateProjectionMatrix();
    camera.lookAt(orbit.target);
    orbit.update();
    // 顺手打开光影和渔网：这两样都关着时，起伏在屏幕上完全看不出来
    if (!state.shade) {
      state.shade = true;
      $('chkShade').checked = true;
      ambLight.visible = dirLight.visible = true;
      if (baseMesh) baseMesh.material = baseMatLambert;
    }
    if (!state.wire) {
      state.wire = true;
      $('chkWire').checked = true;
      if (wireMesh) wireMesh.visible = true;
    }
    renderer.render(scene, camera);
    status('斜视 + 光影 + 渔网：网的起伏就是深度图算出的体积。');
  };

  $('fileImage').onchange = async (e) => {
    if (!e.target.files[0]) return;
    setBaseImage(await loadImageFile(e.target.files[0]), e.target.files[0].name);
    e.target.value = '';
  };
  $('fileDepth').onchange = async (e) => {
    if (!e.target.files[0]) return;
    setDepthImage(await loadImageFile(e.target.files[0]));
    e.target.value = '';
  };
  $('fileDecal').onchange = async (e) => {
    if (!e.target.files[0]) return;
    const im = await loadImageFile(e.target.files[0]);
    addDecal(imageToCanvas(im, im.naturalWidth, im.naturalHeight), im.naturalHeight / im.naturalWidth, 0, 0);
    status('图案已放置，左键拖动到目标位置');
    e.target.value = '';
  };

  // 拖放：无底图时设为底图，否则设为图案
  window.addEventListener('dragover', (e) => e.preventDefault());
  window.addEventListener('drop', async (e) => {
    e.preventDefault();
    const f = e.dataTransfer.files[0];
    if (!f || !f.type.startsWith('image/')) return;
    if (!state.img) setBaseImage(await loadImageFile(f), f.name);
    else {
      const im = await loadImageFile(f);
      addDecal(canvasTexture(im, true), im.naturalHeight / im.naturalWidth, 0, 0);
    }
  });

  function bindSlider(id, valId, fmt, onChange) {
    const el = $(id);
    const show = () => { $(valId).textContent = fmt(el.value); };
    el.addEventListener('input', () => { show(); onChange(parseFloat(el.value)); });
    show();
  }

  let rebuildTimer = null;
  function scheduleRebuild() {
    clearTimeout(rebuildTimer);
    rebuildTimer = setTimeout(buildMesh, 200);
  }

  bindSlider('sldStrength', 'valStrength', (v) => v, (v) => { state.strength = v; if (state.depthImg) scheduleRebuild(); });
  bindSlider('sldRes', 'valRes', (v) => v, (v) => { state.gridRes = v; scheduleRebuild(); });
  bindSlider('sldBlur', 'valBlur', (v) => v, (v) => { state.blur = v; if (state.depthImg) scheduleRebuild(); });
  bindSlider('sldDetail', 'valDetail', (v) => Number(v).toFixed(1), (v) => { state.detail = v; if (state.depthImg) scheduleRebuild(); });

  $('chkInvert').onchange = (e) => { state.invert = e.target.checked; if (state.depthImg) buildMesh(); };
  $('chkShade').onchange = (e) => {
    state.shade = e.target.checked;
    ambLight.visible = dirLight.visible = state.shade;
    if (baseMesh) baseMesh.material = state.shade ? baseMatLambert : baseMatBasic;
  };

  $('chkWire').onchange = (e) => {
    state.wire = e.target.checked;
    if (wireMesh) wireMesh.visible = state.wire;
  };
  $('chkContour').onchange = (e) => {
    state.contour = e.target.checked;
    if (contourMesh) contourMesh.visible = state.contour;
    else if (state.contour && gridInfo) buildMesh();
  };
  $('chkDepth').onchange = (e) => {
    state.showDepth = e.target.checked;
    if (state.depthImg) buildMesh();
    else status('还没有载入深度图');
  };
  $('chkCompare').onchange = (e) => { state.compare = e.target.checked; fitCamera(true); };
  $('chkNormalize').onchange = (e) => { state.normalize = e.target.checked; if (state.depthImg) buildMesh(); };
  bindSlider('sldFlatten', 'valFlatten', (v) => Number(v).toFixed(2), (v) => { state.flatten = v; if (state.depthImg) scheduleRebuild(); });

  $('sldSize').addEventListener('input', (e) => {
    const d = selectedDecal(); if (!d || d.locked) return;
    pushHistoryThrottled();
    d.width = parseFloat(e.target.value);
    $('valSize').textContent = Math.round(d.width);
    buildDecal(d);
  });
  $('sldRot').addEventListener('input', (e) => {
    const d = selectedDecal(); if (!d || d.locked) return;
    pushHistoryThrottled();
    d.twist = parseFloat(e.target.value) * Math.PI / 180;
    $('valRot').textContent = Math.round(parseFloat(e.target.value)) + '°';
    buildDecal(d);
  });
  $('sldWrap').addEventListener('input', (e) => {
    const d = selectedDecal(); if (!d || d.locked) return;
    pushHistoryThrottled();
    d.wrap = parseFloat(e.target.value) / 100;
    $('valWrap').textContent = Math.round(d.wrap * 100) + '%';
    buildDecal(d);
  });
  $('sldOpacity').addEventListener('input', (e) => {
    const d = selectedDecal(); if (!d || d.locked) return;
    pushHistoryThrottled();
    d.opacity = parseFloat(e.target.value) / 100;
    if (d.obj) d.obj.material.opacity = d.opacity;
    $('valOpacity').textContent = Math.round(d.opacity * 100) + '%';
    renderer.render(scene, camera);
  });
  $('sldErase').addEventListener('input', (e) => {
    state.eraseSize = parseFloat(e.target.value);
    $('valErase').textContent = state.eraseSize;
  });
  $('chkHand').onchange = (e) => {
    state.handMode = e.target.checked;
    if (state.handMode && state.eraseMode) {
      state.eraseMode = false;
      $('chkErase').checked = false;
    }
    orbit.mouseButtons.LEFT = state.handMode ? THREE.MOUSE.PAN : null;
    renderer.domElement.style.cursor = state.handMode ? 'grab' : '';
    status(state.handMode ? '抓手模式：左键拖动平移画布（滚轮缩放、右键旋转）' : '已退出抓手模式');
  };
  $('chkErase').onchange = (e) => {
    state.eraseMode = e.target.checked;
    if (state.eraseMode && state.handMode) {
      state.handMode = false;
      $('chkHand').checked = false;
      orbit.mouseButtons.LEFT = null;
      renderer.domElement.style.cursor = '';
    }
    if (!state.eraseMode) eraseCursorEl.style.display = 'none';
    status(state.eraseMode ? '橡皮擦：左键在图案上拖动擦除；再点一下关闭' : '橡皮擦已关闭');
  };
  $('sldProj').addEventListener('input', (e) => {
    const d = selectedDecal(); if (!d || d.locked) return;
    pushHistoryThrottled();
    d.projDepth = parseFloat(e.target.value);
    $('valProj').textContent = Math.round(d.projDepth);
    buildDecal(d);
  });

  $('btnLockDecal').onclick = () => {
    if (!state.decals.length) return;
    const baked = renderFlattened();
    pushHistory(); // 记录烘焙前的贴花
    const hist = history[history.length - 1];
    hist.img = state.img;
    hist.imgName = state.imgName;
    state.decals.forEach((d) => { if (d.obj) { scene.remove(d.obj); d.obj.geometry.dispose(); } });
    state.decals = [];
    state.sel = -1;
    state.img = baked;
    state.imgName = state.imgName;
    buildMesh();
    refreshDecalList(); syncPanel();
    status('已把当前图案烘焙进底图，可以接着贴新的');
  };
  $('btnUnlockDecal').onclick = () => {
    // 兼容旧按钮：没用了，直接提示
    status('现在是烘焙模式：图案已合成进底图，直接在上面继续贴');
  };
  $('btnAddDecal').onclick = () => {
    const d = selectedDecal(); if (!d) return;
    addDecal(d.canvas, d.aspect, d.bx, d.by);
  };
  $('btnDelDecal').onclick = () => {
    const d = selectedDecal(); if (!d) return;
    pushHistory();
    if (d.obj) { scene.remove(d.obj); d.obj.geometry.dispose(); }
    state.decals.splice(state.sel, 1);
    state.sel = state.decals.length - 1;
    refreshDecalList(); syncPanel();
  };

  // ---------- 渲染循环 ----------
  function tick() {
    requestAnimationFrame(tick);
    orbit.update();
    const cw = wrap.clientWidth, ch = wrap.clientHeight;
    if (state.compare && flatMesh) {
      const hw = Math.floor(cw / 2);
      renderer.setScissorTest(true);
      renderer.setViewport(0, 0, hw, ch);
      renderer.setScissor(0, 0, hw, ch);
      renderer.render(flatScene, camera);
      renderer.setViewport(hw, 0, cw - hw, ch);
      renderer.setScissor(hw, 0, cw - hw, ch);
      renderer.render(scene, camera);
      renderer.setScissorTest(false);
    } else {
      renderer.setViewport(0, 0, cw, ch);
      renderer.render(scene, camera);
    }
  }

  fitCamera(false);
  tick();

  status('渲染器 ' + (renderer.capabilities.isWebGL2 ? 'WebGL2' : 'WebGL1') +
    '，最大纹理 ' + renderer.capabilities.maxTextureSize + 'px。');

  if (/[?&]demo=1/.test(location.search)) loadDemo();
})();
