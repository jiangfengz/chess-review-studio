"use strict";

// The atlas contains one 64px tile per piece in KQRBNPkqrbnp order.
// Rows 0/1 are the wood/blue pieces, rows 2/3 their eight rank-label samples.
const WatchScreenshot = (() => {
  const tile = 64, order = "KQRBNPkqrbnp";
  let atlasPromise;

  function pixels(image, width, height, box = [0, 0, image.naturalWidth, image.naturalHeight]) {
    const canvas = document.createElement("canvas");
    canvas.width = width;
    canvas.height = height;
    const ctx = canvas.getContext("2d", {willReadFrequently:true});
    ctx.drawImage(image, ...box, 0, 0, width, height);
    return ctx.getImageData(0, 0, width, height);
  }

  function background(style, r, g, b) {
    if (style === 0) {
      if (Math.abs(r-181)<23 && Math.abs(g-136)<22 && Math.abs(b-99)<22) return -1;
      if (Math.abs(r-239)<19 && Math.abs(g-217)<20 && Math.abs(b-181)<21) return 1;
    } else {
      if (r>=49 && r<=122 && g>=108 && g<=165 && b>=147 && b<=199 && g-r>15 && b-g>12) return -1;
      if (r>229 && g>218 && b>207 && r-b>=5 && r-b<42) return 1;
    }
    return 0;
  }

  // Each interior grid line repeats a light/dark boundary across several ranks
  // or files, even when a piece or a last-move highlight hides part of it.
  function axisGrids(edges) {
    const strength = edges.map((n, i) => n + (edges[i-1] || 0) + (edges[i+1] || 0));
    const peaks = [];
    for (let i = 1; i < edges.length - 1; i++) {
      if (edges[i] >= 2 && edges[i] >= edges[i-1] && edges[i] >= edges[i+1]) peaks.push(i);
    }
    peaks.sort((a,b) => strength[b] - strength[a] || edges[b] - edges[a]);
    const selected = [];
    for (const peak of peaks) {
      if (selected.every(p => Math.abs(peak-p)>2)) selected.push(peak);
      if (selected.length === 90) break;
    }
    selected.sort((a,b) => a-b);
    const grids = [];
    for (let a = 0; a < selected.length; a++) {
      for (let b = a+1; b < selected.length; b++) {
        const step = (selected[b]-selected[a])/6, start = selected[a]-step;
        if (step<9 || start < -1.5 || start+8*step > edges.length+1.5) continue;
        let score = 0, hits = 0, sumK = 0, sumX = 0, sumKK = 0, sumKX = 0;
        for (let k = 1; k <= 7; k++) {
          const expected = Math.round(start+k*step);
          const edge = strength[expected];
          if (edge > step*.6) {
            // Fit all visible boundaries, so rounding one endpoint does not
            // displace the small rank labels on a scaled screenshot.
            const center = expected + (edges[expected+1]-edges[expected-1])/edge;
            hits++;
            sumK += k;
            sumX += center;
            sumKK += k*k;
            sumKX += k*center;
          }
          score += Math.min(1, edge/(step*5));
        }
        if (hits >= 6) {
          const fitted = (hits*sumKX-sumK*sumX)/(hits*sumKK-sumK*sumK);
          grids.push({start:(sumX-fitted*sumK)/hits, step:fitted, score});
        }
      }
    }
    return grids.sort((a,b) => b.score-a.score).slice(0, 24);
  }

  function locate(image) {
    const {width:w, height:h, data} = image;
    let best;
    for (const style of [0, 1]) {
      const colors = new Int8Array(w*h), xs = new Uint32Array(w), ys = new Uint32Array(h);
      const above = new Int32Array(w).fill(-10);
      for (let y = 0; y < h; y++) {
        let left = -10;
        for (let x = 0; x < w; x++) {
          const i = y*w+x, p = 4*i;
          const color = background(style, data[p], data[p+1], data[p+2]);
          colors[i] = color;
          if (!color) continue;
          if (x-left<=4 && colors[y*w+left] === -color) xs[Math.ceil((x+left)/2)]++;
          if (y-above[x]<=4 && colors[above[x]*w+x] === -color) ys[Math.ceil((y+above[x])/2)]++;
          left = x;
          above[x] = y;
        }
      }
      const columns = axisGrids(xs), rows = axisGrids(ys);
      for (const gx of columns) for (const gy of rows) {
        if (Math.abs(gx.step/gy.step-1) > .12) continue;
        let matched = 0, evidence = 0;
        for (let r = 0; r < 8; r++) for (let c = 0; c < 8; c++) {
          const sign = (r+c)%2 ? -1 : 1;
          let votes = 0;
          for (const dy of [.16,.5,.84]) for (const dx of [.11,.5,.89]) {
            const y = Math.floor(gy.start+(r+dy)*gy.step);
            const x = Math.floor(gx.start+(c+dx)*gx.step);
            votes += sign * colors[y*w+x];
          }
          if (votes >= 3) matched++;
          evidence += votes;
        }
        if (matched < 52) continue;
        const score = evidence/9 + gx.score + gy.score;
        if (!best || score > best.score) best = {style, score, x:gx.start, y:gy.start, w:8*gx.step, h:8*gy.step};
      }
    }
    return best;
  }

  function ink(style, r, g, b) {
    if (style === 0) {
      if (Math.max(r,g,b)<120) return 1;
      if (Math.min(r,g,b)>195 && Math.max(r,g,b)-Math.min(r,g,b)<28) return 2;
    } else {
      if (r-g>25 && r>155 && b>120) return 2; // pink highlights and white pieces
      if (b-g>35 && (g<104 || r>g+3) && g<140) return 1; // violet and navy
    }
    return 0;
  }

  function descriptor(img, col, row, style) {
    const bins = new Uint8Array(tile*tile/2);
    let count = 0;
    for (let y = 3; y < tile-2; y++) for (let x = 3; x < tile-3; x++) {
      // Exclude the corners occupied by coordinate labels on either background.
      if (style === 0 ? (x>=54 && y<15 || x<11 && y>=50)
                      : (x<15 && y<21 || x>=49 && y>=48)) continue;
      const p = 4*((row*tile+y)*img.width + col*tile+x);
      const channel = ink(style, img.data[p], img.data[p+1], img.data[p+2]);
      if (channel) {
        bins[2*((y>>1)*(tile/2)+(x>>1))+channel-1]++;
        count++;
      }
    }
    return {bins, count};
  }

  function recognizePiece(sample, references) {
    if (sample.count<85) return {piece:".", uncertain:sample.count>40};
    let best = 0, second = 0, piece = ".";
    for (let t = 0; t < references.length; t++) {
      const ref = references[t];
      let overlap = 0;
      for (let i = 0; i < sample.bins.length; i++) overlap += Math.min(sample.bins[i], ref.bins[i]);
      const score = overlap/(sample.count+ref.count-overlap);
      if (score > best) {
        second = best;
        best = score;
        piece = order[t];
      } else second = Math.max(second, score);
    }
    return {piece, uncertain:best < .49 || best-second < .045};
  }

  function rankLabel(img, col, row, style, dark) {
    const [x0,y0,x1,y1] = style===0 ? [54,1,64,15] : [2,4,14,21];
    const mask = [];
    for (let y = y0; y < y1; y++) for (let x = x0; x < x1; x++) {
      const p = 4*((row*tile+y)*img.width + col*tile+x);
      const green = img.data[p+1], threshold = style===0 ? 176 : 185;
      mask.push(dark ? green>threshold : green<threshold);
    }
    return mask;
  }

  function labelMatch(a, b) {
    let common = 0, union = 0;
    for (let i = 0; i < a.length; i++) {
      if (a[i] && b[i]) common++;
      if (a[i] || b[i]) union++;
    }
    return common / Math.max(1, union);
  }

  async function templates() {
    if (!atlasPromise) {
      const img = new Image();
      img.src = "/static/watch-screenshot-templates.png";
      atlasPromise = img.decode().then(() => {
        const atlas = pixels(img, img.naturalWidth, img.naturalHeight);
        return [0,1].map(style => ({
          pieces:Array.from(order, (_, i) => descriptor(atlas, i, style, style)),
          ranks:Array.from({length:8}, (_, r) => rankLabel(atlas, r, style+2, style, (r+(style===0 ? 7 : 0))%2))
        }));
      }).catch(() => { atlasPromise = null; throw new Error("无法读取棋子识别模板，请刷新后重试。"); });
    }
    return atlasPromise;
  }

  async function recognize(file) {
    if (file.size>32*1024*1024) throw new Error("图片过大，请裁剪到完整棋盘后再试。");
    const url = URL.createObjectURL(file), img = new Image();
    try {
      img.src = url;
      try { await img.decode(); } catch { throw new Error("无法读取图片，请选择 PNG、JPEG 或 WebP 截图。"); }
      const w = img.naturalWidth, h = img.naturalHeight, scale = Math.min(1, 1280/Math.max(w,h));
      if (Math.min(w,h)<80) throw new Error("截图太小，请截取清晰、完整的棋盘。");
      const resized = pixels(img, Math.max(1, Math.round(w*scale)), Math.max(1, Math.round(h*scale)));
      const grid = locate(resized);
      if (!grid) throw new Error("未找到完整棋盘。请保留全部 64 格，使用木色经典或蓝色彩绘样式。");
      const {style} = grid, refs = (await templates())[style];
      const board = pixels(img, tile*8, tile*8, [
        grid.x*w/resized.width, grid.y*h/resized.height, grid.w*w/resized.width, grid.h*h/resized.height
      ]);
      const pieces = [], uncertain = [];
      let normal = 0, reversed = 0, confident = 0;
      for (let r = 0; r < 8; r++) {
        const edge = style===0 ? 7 : 0;
        const label = rankLabel(board, edge, r, style, (r+edge)%2);
        normal += labelMatch(label, refs.ranks[r]);
        reversed += labelMatch(label, refs.ranks[7-r]);
        for (let c = 0; c < 8; c++) {
          const match = recognizePiece(descriptor(board, c, r, style), refs.pieces);
          if (match.uncertain) uncertain.push(pieces.length);
          else if (match.piece!==".") confident++;
          pieces.push(match.piece);
        }
      }
      if (confident<2) throw new Error("未能匹配棋子，请使用清晰的木色经典或蓝色彩绘棋盘截图。");
      const orientationKnown = Math.max(normal, reversed)>2.2 && Math.abs(normal-reversed)>.65;
      return {pieces, uncertain, orientationKnown, blackBottom:orientationKnown && reversed>normal};
    } finally { URL.revokeObjectURL(url); }
  }
  return {recognize};
})();
