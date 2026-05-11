/**
 * DesignFlow AI - 服务端入口
 * 使用说明：
 *   1. 安装依赖: npm install
 *   2. 设置环境变量（参考 .env.example）
 *   3. 启动: node index.js
 *
 * 环境变量说明：
 *   PORT=3001
 *   GEMINI_API_KEY=  （Google AI Studio Key，用于文案生成）
 *   DMX_API_KEY=     （DMXAPI Key，用于图片生成）
 *   JIMENG_AK= / JIMENG_SK=  （火山引擎，即梦AI）
 *   OSS_ACCESS_KEY_ID= / OSS_ACCESS_KEY_SECRET= （阿里云OSS）
 */

const express = require('express');
const cors = require('cors');
const path = require('path');
const fs = require('fs');
const { spawn, exec } = require('child_process');
const https = require('https');
const http = require('http');

// ═══ 配置（所有敏感 Key 优先读环境变量）═════════════════════════════════
const CONFIG = {
  PORT: process.env.PORT || 3001,

  OSS_ACCESS_KEY_ID: process.env.OSS_ACCESS_KEY_ID || 'YOUR_OSS_KEY_ID',
  OSS_ACCESS_KEY_SECRET: process.env.OSS_ACCESS_KEY_SECRET || 'YOUR_OSS_KEY_SECRET',

  // 即梦 AI（火山引擎）
  JIMENG_AK: process.env.JIMENG_AK || 'YOUR_JIMENG_AK',
  JIMENG_SK: process.env.JIMENG_SK || '',
  JIMENG_SERVICE: 'cv',
  JIMENG_VERSION: '2022-08-31',
  JIMENG_REGION: 'cn-north-1',
  JIMENG_HOST: 'visual.volcengineapi.com',

  // Gemini API (Google AI Studio)
  GEMINI_API_KEY: process.env.GEMINI_API_KEY || 'YOUR_GEMINI_API_KEY',
  GEMINI_BASE_URL: 'https://generativelanguage.googleapis.com',

  // DMX API（图片生成中转）
  DMX_API_KEY: process.env.DMX_API_KEY || 'YOUR_DMX_API_KEY',
};

// ═══ Express 应用 ════════════════════════════════════════════════════════
const app = express();
app.use(cors());
app.use(express.json({ limit: '50mb' }));

// ── 静态文件服务 ──────────────────────────────────────────────────────
const staticRoot = path.join(__dirname, '..', 'designflow', 'dist');
if (fs.existsSync(staticRoot)) {
  app.use(express.static(staticRoot));
  console.log(`[静态] 托管: ${staticRoot}`);
} else {
  console.log(`[警告] 静态目录不存在: ${staticRoot}`);
}

// 兜底：直接服务 designflow/dist/index.html
app.get('/', (req, res) => {
  const idx = path.join(__dirname, '..', 'designflow', 'dist', 'index.html');
  if (fs.existsSync(idx)) {
    res.sendFile(idx);
  } else {
    res.send('DesignFlow AI - 请先运行 Vite 构建');
  }
});

// ═══ 健康检查 ═══════════════════════════════════════════════════════════
app.get('/api/health', (req, res) => {
  res.json({ ok: true, time: new Date().toISOString(), version: '1.1' });
});

// ═══ 配置状态查询 ═══════════════════════════════════════════════════════
app.get('/api/config', (req, res) => {
  res.json({
    geminiConfigured: !!CONFIG.GEMINI_API_KEY && !CONFIG.GEMINI_API_KEY.startsWith('YOUR_'),
    dmxConfigured: !!CONFIG.DMX_API_KEY && !CONFIG.DMX_API_KEY.startsWith('YOUR_'),
    jimengConfigured: !!CONFIG.JIMENG_SK,
    ossConfigured: !!CONFIG.OSS_ACCESS_KEY_SECRET && !CONFIG.OSS_ACCESS_KEY_SECRET.startsWith('YOUR_'),
  });
});

// ════════════════════════════════════════════════════════════════════════
//  内部工具函数
// ════════════════════════════════════════════════════════════════════════

// 用 https 模块把图片 URL 下载为 base64
function downloadImageAsBase64(imgUrl) {
  return new Promise((resolve, reject) => {
    const lib = imgUrl.startsWith('https') ? https : http;
    lib.get(imgUrl, (res) => {
      const chunks = [];
      res.on('data', c => chunks.push(c));
      res.on('end', () => resolve(Buffer.concat(chunks).toString('base64')));
      res.on('error', reject);
    }).on('error', reject);
  });
}

// DMXAPI 图片编辑（支持 qwen-image-edit-plus）
async function callDmxApi(imageFile, prompt, size, apiKey) {
  const key = apiKey || CONFIG.DMX_API_KEY;
  const url = 'https://www.dmxapi.cn/v1/images/edits';
  const safeEnv = { ...process.env, HTTP_PROXY: '', HTTPS_PROXY: '', ALL_PROXY: '', http_proxy: '', https_proxy: '', all_proxy: '' };

  const output = await new Promise((resolve, reject) => {
    const proc = spawn('curl', [
      '-s', '--max-time', '180',
      '-X', 'POST', url,
      '-H', `Authorization: Bearer ${key}`,
      '-F', `image[]=@${imageFile}`,
      '-F', 'model=qwen-image-edit-plus',
      '-F', `size=${size}`,
      '-F', 'quality=medium',
      '-F', `prompt=${prompt}`,
    ], { env: safeEnv });

    let buf = '';
    proc.stdout.on('data', d => { buf += d.toString(); });
    proc.stderr.on('data', () => {});
    proc.on('close', code => {
      if (code !== 0) return reject(new Error(`curl 退出码 ${code}`));
      resolve(buf);
    });
    proc.on('error', reject);
  });

  let result;
  try { result = JSON.parse(output); }
  catch(e) { throw new Error('DMXAPI 返回非 JSON: ' + output.slice(0, 100)); }

  if (result.error) throw new Error(result.error?.message || JSON.stringify(result.error));

  const img = result.data?.[0] || result.images?.[0] || result;

  // qwen-image-edit-plus 返回 url，需要下载转 base64
  if (img?.url) {
    console.log('[DMXAPI] 图片 URL 响应，正在下载…');
    const b64 = await downloadImageAsBase64(img.url);
    return b64;
  }

  const b64 = img?.b64_json || img?.base64 || (typeof img === 'string' ? img : null);
  if (!b64) throw new Error('DMXAPI 返回无法解析的图片格式: ' + JSON.stringify(img).slice(0, 100));
  return b64;
}

// exec promise wrapper
function execPromise(cmd) {
  return new Promise((resolve, reject) => {
    exec(cmd, (err, stdout, stderr) => {
      if (err) return reject(err);
      resolve(stdout);
    });
  });
}

// ─── GPT Image 2 图片生成端点 ────────────────────────────────────────────
app.post('/api/openai/generate', express.json({ limit: '50mb' }), async (req, res) => {
  try {
    const { image_base64, prompt, size, model, apiKey } = req.body;
    if (!image_base64 || !prompt) {
      return res.status(400).json({ error: '缺少 image_base64 或 prompt' });
    }
    if (!image_base64 || image_base64.length < 100) {
      return res.status(400).json({ error: 'image_base64 数据无效' });
    }

    console.log('[OpenAI Generate] 接收请求, model:', model || 'qwen-image-edit-plus');

    // 写入临时文件
    const tmpFile = `/tmp/gpt-input-${Date.now()}.png`;
    const b64Data = image_base64.replace(/^data:image\/\w+;base64,/, '');
    fs.writeFileSync(tmpFile, Buffer.from(b64Data, 'base64'));
    console.log('[OpenAI Generate] 临时文件大小:', fs.statSync(tmpFile).size, 'bytes');

    const targetModel = model || 'qwen-image-edit-plus';
    const resultB64 = await callDmxApi(tmpFile, prompt, size || '1024x1024', apiKey);
    console.log('[OpenAI Generate] ✅ 成功, base64 长度:', resultB64.length);

    // 清理
    try { fs.unlinkSync(tmpFile); } catch(e) {}

    res.json({
      ok: true,
      data: [{ b64_json: resultB64, url: null }],
    });
  } catch (err) {
    console.error('[OpenAI Generate] ❌ 错误:', err.message);
    res.status(500).json({ error: err.message });
  }
});

// ─── 即梦 AI 文生图 ──────────────────────────────────────────────────────
function signJimeng(paramsStr, secret) {
  const crypto = require('crypto-js');
  const signStr = paramsStr + '&' + secret;
  return crypto.enc.Base64.stringify(crypto.HmacSHA256(signStr, secret));
}

app.post('/api/jimeng/text2image', async (req, res) => {
  try {
    const { prompt, width = 1024, height = 1024, style_id } = req.body;
    if (!prompt) return res.status(400).json({ error: '缺少 prompt' });

    const ak = CONFIG.JIMENG_AK, sk = CONFIG.JIMENG_SK;
    if (!ak || !sk) return res.status(500).json({ error: '即梦 AK/SK 未配置' });

    const body = JSON.stringify({
      model: 'general-v1.4',
      prompt,
      width, height,
      ...(style_id ? { style_id: parseInt(style_id) } : {}),
      num: 1,
    });
    const bodyHash = require('crypto-js').SHA256(body).toString();
    const xDate = new Date().toISOString().replace(/[:-]/g, '').replace('T', 'T').slice(0, 15) + 'Z';
    const canonicalHeaders = `content-type:application/json\nhost:${CONFIG.JIMENG_HOST}\nx-content-sha256:${bodyHash}\nx-date:${xDate}\n`;
    const signedHeaders = 'content-type;host;x-content-sha256;x-date';
    const canonicalReq = `POST\n/\n\n${canonicalHeaders}${signedHeaders}\n`;
    const canonicalHash = require('crypto-js').SHA256(canonicalReq).toString();
    const auth = `HMAC-SHA256\nCredential=${ak}/${xDate.slice(0,8)}/cn-north-1/cv/request\nSignedHeaders=${signedHeaders}\n${canonicalHash}`;

    const authBase64 = require('crypto-js').enc.Base64.stringify(require('crypto-js').SHA256(auth, sk));

    const result = await new Promise((resolve, reject) => {
      const options = {
        hostname: CONFIG.JIMENG_HOST,
        path: '/',
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Host': CONFIG.JIMENG_HOST,
          'X-Content-Sha256': bodyHash,
          'X-Date': xDate,
          'Authorization': authBase64,
        }
      };
      const proto = CONFIG.JIMENG_HOST.includes('volcengine') ? https : https;
      const req2 = proto.request(options, (r) => {
        let data = '';
        r.on('data', c => data += c);
        r.on('end', () => {
          try { resolve(JSON.parse(data)); }
          catch(e) { reject(new Error('火山引擎返回非 JSON')); }
        });
      });
      req2.on('error', reject);
      req2.write(body);
      req2.end();
    });

    if (result.code !== 0) return res.status(500).json({ error: result.message });

    const taskId = result.data?.task_id;
    if (!taskId) return res.status(500).json({ error: '未获取到 task_id' });

    // 轮询结果
    let imageUrl = null;
    for (let i = 0; i < 30; i++) {
      await new Promise(r => setTimeout(r, 3000));
      const status = await new Promise((resolve, reject) => {
        const body2 = JSON.stringify({ task_id: taskId });
        const req3 = https.request({
          hostname: CONFIG.JIMENG_HOST, path: '/', method: 'POST',
          headers: { 'Content-Type': 'application/json', 'Host': CONFIG.JIMENG_HOST, 'X-Date': xDate }
        }, (r) => {
          let d = ''; r.on('data', c => d += c); r.on('end', () => {
            try { resolve(JSON.parse(d)); } catch(e) { resolve({}); }
          });
        });
        req3.on('error', reject);
        req3.write(body2); req3.end();
      });
      if (status.data?.images?.length > 0) {
        imageUrl = status.data.images[0].url;
        break;
      }
    }

    if (!imageUrl) return res.status(500).json({ error: '图片生成超时' });

    // 下载图片转 base64
    const b64 = await downloadImageAsBase64(imageUrl);
    res.json({ ok: true, data: [{ url: imageUrl, b64_json: b64 }] });
  } catch (err) {
    console.error('[即梦] 错误:', err.message);
    res.status(500).json({ error: err.message });
  }
});

// ─── Gemini 文案生成 ──────────────────────────────────────────────────────
app.post('/api/gemini/generate', async (req, res) => {
  try {
    const { prompt, system, model } = req.body;
    if (!prompt) return res.status(400).json({ error: '缺少 prompt' });

    const geminiModel = model || 'gemini-2.5-flash-preview-05-20';
    const apiUrl = `${CONFIG.GEMINI_BASE_URL}/v1beta/models/${geminiModel}:generateContent?key=${CONFIG.GEMINI_API_KEY}`;

    const body = {
      contents: [{ role: 'user', parts: [{ text: prompt }] }],
      generationConfig: { maxOutputTokens: 2048, temperature: 0.8 },
    };
    if (system) {
      body.systemInstruction = { parts: [{ text: system }] };
    }

    const result = await fetch(apiUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });

    const data = await result.json();
    if (!result.ok) {
      return res.status(502).json({ error: data?.error?.message || 'Gemini 请求失败' });
    }

    const text = data?.candidates?.[0]?.content?.parts?.[0]?.text || '';
    res.json({ ok: true, text });
  } catch (err) {
    console.error('[Gemini] 错误:', err.message);
    res.status(500).json({ error: err.message });
  }
});

// ─── Gemini Vision（图片分析）─────────────────────────────────────────────
app.post('/api/gemini/vision', async (req, res) => {
  try {
    const { image_base64, prompt } = req.body;
    if (!image_base64 || !prompt) return res.status(400).json({ error: '缺少 image_base64 或 prompt' });

    const b64 = image_base64.replace(/^data:image\/\w+;base64,/, '');
    const apiUrl = `${CONFIG.GEMINI_BASE_URL}/v1beta/models/gemini-2.0-flash:generateContent?key=${CONFIG.GEMINI_API_KEY}`;

    const body = {
      contents: [{
        parts: [
          { text: prompt },
          { inlineData: { mimeType: 'image/png', data: b64 } }
        ]
      }]
    };

    const result = await fetch(apiUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });
    const data = await result.json();
    if (!result.ok) return res.status(502).json({ error: data?.error?.message || 'Gemini Vision 请求失败' });

    const text = data?.candidates?.[0]?.content?.parts?.[0]?.text || '';
    res.json({ ok: true, text });
  } catch (err) {
    console.error('[Gemini Vision] 错误:', err.message);
    res.status(500).json({ error: err.message });
  }
});

// ─── Nano Banana 高清超分 ─────────────────────────────────────────────────
app.post('/api/nano/upscale', async (req, res) => {
  try {
    const { image_base64, scale = 4 } = req.body;
    if (!image_base64) return res.status(400).json({ error: '缺少 image_base64' });

    const nanoKey = process.env.NANO_API_KEY;
    if (!nanoKey) return res.status(500).json({ error: 'NANO_API_KEY 未配置' });

    const b64 = image_base64.replace(/^data:image\/\w+;base64,/, '');
    const apiUrl = `https://api.nanobananai.com/v1beta/images/upscale?key=${nanoKey}&scale=${scale}`;

    const result = await fetch(apiUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ image: `data:image/png;base64,${b64}` }),
    });

    const data = await result.json();
    if (!result.ok) return res.status(500).json({ error: data?.error || 'Nano Banana 请求失败' });

    res.json({ ok: true, data });
  } catch (err) {
    console.error('[Nano Banana] 错误:', err.message);
    res.status(500).json({ error: err.message });
  }
});

// ─── 模板列表 ──────────────────────────────────────────────────────────────
const TEMPLATES_METADATA_FILE = path.join(__dirname, '..', 'designflow', 'src', 'data', 'templates-metadata.json');
app.get('/api/templates', (req, res) => {
  if (fs.existsSync(TEMPLATES_METADATA_FILE)) {
    res.sendFile(TEMPLATES_METADATA_FILE);
  } else {
    res.json({ templates: [], count: 0 });
  }
});

// ─── OSS 上传 ──────────────────────────────────────────────────────────────
const ALI_OSS = require('ali-oss');
let ossClient = null;
try {
  if (CONFIG.OSS_ACCESS_KEY_ID && CONFIG.OSS_ACCESS_KEY_SECRET) {
    ossClient = new ALI_OSS({
      region: 'oss-cn-shanghai',
      accessKeyId: CONFIG.OSS_ACCESS_KEY_ID,
      accessKeySecret: CONFIG.OSS_ACCESS_KEY_SECRET,
      bucket: 'lovart-assets',
    });
    console.log('[OSS] 已配置阿里云 OSS');
  }
} catch(e) {
  console.log('[OSS] 初始化失败:', e.message);
}

app.post('/api/oss/upload', express.json({ limit: '50mb' }), async (req, res) => {
  if (!ossClient) return res.status(500).json({ error: 'OSS 未配置' });
  try {
    const { image_base64, filename } = req.body;
    if (!image_base64) return res.status(400).json({ error: '缺少 image_base64' });
    const b64 = image_base64.replace(/^data:image\/\w+;base64,/, '');
    const buf = Buffer.from(b64, 'base64');
    const key = `uploads/${Date.now()}-${filename || 'image.png'}`;
    const result = await ossClient.put(key, require('buffer').Buffer.from(b64, 'base64'));
    res.json({ ok: true, url: result.url });
  } catch (err) {
    console.error('[OSS] 上传失败:', err.message);
    res.status(500).json({ error: err.message });
  }
});

// ─── PSD 分层导出 ─────────────────────────────────────────────────────────
app.post('/api/psd/layered', express.json({ limit: '50mb' }), async (req, res) => {
  try {
    const { image_base64, size } = req.body;
    if (!image_base64) return res.status(400).json({ error: '缺少图片数据' });

    const tmpFile = `/tmp/psd-layer-${Date.now()}.png`;
    const b64 = image_base64.replace(/^data:image\/\w+;base64,/, '');
    fs.writeFileSync(tmpFile, Buffer.from(b64, 'base64'));
    console.log('[PSD Layered] 文件大小:', fs.statSync(tmpFile).size, 'bytes');

    const [w, h] = (size || '1024x1024').split('x').map(Number);

    // 三步处理
    const prompts = [
      `Remove all objects, people, products and text from this image. Keep only the clean background. Extend the background naturally and seamlessly.`,
      `Remove the background completely, keep ONLY the product/object with perfect edge details. Transparent background PNG.`,
      `Extract and show ONLY the text and UI icons/labels. Remove the background and the main product/object. Keep text as-is, transparent background.`,
    ];
    const layerNames = ['background_layer', 'product_layer', 'text_layer'];
    const layers = [];

    for (let i = 0; i < prompts.length; i++) {
      console.log(`[PSD Layered] 处理 ${layerNames[i]} (${i+1}/3)...`);
      const b64 = await callDmxApi(tmpFile, prompts[i], `${w}x${h}`);
      layers.push({ name: layerNames[i], base64: b64 });
      console.log(`[PSD Layered] ✅ ${layerNames[i]} 完成, base64 长度:`, b64.length);
    }

    try { fs.unlinkSync(tmpFile); } catch(e) {}
    res.json({ ok: true, layers });
  } catch (err) {
    console.error('[PSD Layered] 错误:', err.message);
    res.status(500).json({ error: err.message });
  }
});

// ─── 产品图美化 ─────────────────────────────────────────────────────────
app.post('/api/psd/enhance-product', express.json({ limit: '50mb' }), async (req, res) => {
  try {
    const { image_base64, size } = req.body;
    if (!image_base64) return res.status(400).json({ error: '缺少图片数据' });

    const tmpFile = `/tmp/psd-enhance-${Date.now()}.png`;
    const b64 = image_base64.replace(/^data:image\/\w+;base64,/, '');
    fs.writeFileSync(tmpFile, Buffer.from(b64, 'base64'));

    const [w, h] = (size || '1024x1024').split('x').map(Number);
    const prompt = `Enhance this product photo: improve lighting, contrast, and colors. Make the product look more professional and appealing. Remove background completely, keep product with sharp edges, transparent background PNG.`;

    console.log('[Enhance Product] 美化中...');
    const resultB64 = await callDmxApi(tmpFile, prompt, `${w}x${h}`);
    console.log('[Enhance Product] ✅ 完成');

    try { fs.unlinkSync(tmpFile); } catch(e) {}
    res.json({ ok: true, image_base64: resultB64 });
  } catch (err) {
    console.error('[Enhance Product] 错误:', err.message);
    res.status(500).json({ error: err.message });
  }
});

// ─── 生成 PSD 文件 ─────────────────────────────────────────────────────
app.post('/api/psd/generate', express.json({ limit: '50mb' }), async (req, res) => {
  try {
    const { layers, width, height } = req.body;
    if (!layers || !Array.isArray(layers) || layers.length === 0) {
      return res.status(400).json({ error: 'layers 数组不能为空' });
    }

    const { writePsdBuffer } = require('ag-psd');
    const PNG = require('pngjs').PNG;

    const psdChildren = await Promise.all(layers.map(async (layer, idx) => {
      const base64Data = layer.base64.replace(/^data:image\/\w+;base64,/, '');
      const imgBuffer = Buffer.from(base64Data, 'base64');

      let png;
      try {
        png = PNG.sync.read(imgBuffer);
      } catch (e) {
        console.warn(`[PSD] 第${idx + 1}层解码失败，跳过: ${e.message}`);
        return null;
      }

      const numPixels = png.width * png.height;
      const r = new Uint8Array(numPixels);
      const g = new Uint8Array(numPixels);
      const b = new Uint8Array(numPixels);
      const a = new Uint8Array(numPixels);
      for (let i = 0; i < numPixels; i++) {
        const offset = i * 4;
        r[i] = png.data[offset];
        g[i] = png.data[offset + 1];
        b[i] = png.data[offset + 2];
        a[i] = png.data[offset + 3];
      }

      return {
        name: layer.name || `图层 ${idx + 1}`,
        left: 0, top: 0,
        right: png.width, bottom: png.height,
        channels: [{ data: r }, { data: g }, { data: b }, { data: a }],
      };
    }));

    const validChildren = psdChildren.filter(Boolean);
    if (validChildren.length === 0) {
      return res.status(400).json({ error: '没有有效的图层数据' });
    }

    const psdW = width || validChildren[0].right;
    const psdH = height || validChildren[0].bottom;

    const psdBuffer = writePsdBuffer({
      width: psdW, height: psdH, children: validChildren,
    });

    console.log(`[PSD生成] ✅ 完成，共 ${validChildren.length} 层，${Math.round(psdBuffer.byteLength / 1024)}KB`);

    res.setHeader('Content-Type', 'application/octet-stream');
    res.setHeader('Content-Disposition', 'attachment; filename="designflow.psd"');
    res.send(Buffer.from(psdBuffer));
  } catch (err) {
    console.error('[PSD生成] 错误:', err.message);
    res.status(500).json({ error: err.message });
  }
});

// ─── 启动服务 ──────────────────────────────────────────────────────────────
app.listen(CONFIG.PORT, () => {
  console.log(`\n🚀 DesignFlow AI 后端服务已启动`);
  console.log(`   地址: http://localhost:${CONFIG.PORT}`);
  console.log(`   前端: http://localhost:${CONFIG.PORT}/`);
  console.log(`\n📋 API 配置状态:`);
  console.log(`   ${CONFIG.OSS_ACCESS_KEY_ID.startsWith('YOUR_') ? '⚠️' : '✅'} OSS: ${CONFIG.OSS_ACCESS_KEY_ID.startsWith('YOUR_') ? '未配置（使用 YOUR_OSS_KEY_ID）' : '已配置'}`);
  console.log(`   ${CONFIG.GEMINI_API_KEY.startsWith('YOUR_') ? '⚠️' : '✅'} Gemini API: ${CONFIG.GEMINI_API_KEY.startsWith('YOUR_') ? '未配置（使用 YOUR_GEMINI_API_KEY）' : '已配置'}`);
  console.log(`   ${CONFIG.DMX_API_KEY.startsWith('YOUR_') ? '⚠️' : '✅'} DMX API: ${CONFIG.DMX_API_KEY.startsWith('YOUR_') ? '未配置（使用 YOUR_DMX_API_KEY）' : '已配置'}`);
  console.log(`   ${CONFIG.JIMENG_SK ? '✅' : '⚠️'} 即梦 AI: ${CONFIG.JIMENG_SK ? '已配置' : '未配置（请设置 JIMENG_SK 环境变量）'}`);
  console.log(`\n   启动方式: PORT=3001 GEMINI_API_KEY=xxx DMX_API_KEY=xxx node index.js`);
});
