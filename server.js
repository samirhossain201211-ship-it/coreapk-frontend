'use strict';

const express       = require('express');
const cors          = require('cors');
const multer        = require('multer');
const AdmZip        = require('adm-zip');
const { v4: uuidv4} = require('uuid');
const path          = require('path');
const fs            = require('fs');
const { execFile, exec } = require('child_process');
const crypto        = require('crypto');

/* =============================================
   APP INIT
============================================= */
const app  = express();
const PORT = process.env.PORT || 3000;

/* =============================================
   CORS — ONLY ALLOW OUR NETLIFY DOMAIN
============================================= */
const ALLOWED_ORIGINS = [
  'https://core-apk.netlify.app/',
  'https://coreapk-2ed01.firebaseapp.com',
  'http://localhost:3000',
  'http://localhost:5500',
  'http://127.0.0.1:5500'
];

app.use(cors({
  origin: (origin, callback) => {
    if (!origin || ALLOWED_ORIGINS.includes(origin)) {
      callback(null, true);
    } else {
      callback(new Error(`CORS Policy: Origin "${origin}" is not allowed.`));
    }
  },
  methods: ['GET', 'POST', 'OPTIONS'],
  allowedHeaders: ['Content-Type', 'Authorization', 'X-Requested-With'],
  credentials: true
}));

app.use(express.json({ limit: '50mb' }));
app.use(express.urlencoded({ extended: true, limit: '50mb' }));

/* =============================================
   PATHS & CONSTANTS
============================================= */
const WORKSPACE_ROOT = path.join(__dirname, 'workspaces');
const ANDROID_TEMPLATE = path.join(__dirname, 'android_template');
const DOWNLOADS_DIR = path.join(__dirname, 'downloads');
const ANDROID_HOME = process.env.ANDROID_HOME || '/opt/android-sdk';
const GRADLE_CMD = path.join(ANDROID_TEMPLATE, 'gradlew');

// In-memory job store (use Redis in production)
const buildJobs = new Map();

// Ensure required directories exist
[WORKSPACE_ROOT, DOWNLOADS_DIR].forEach(dir => {
  if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
});

/* =============================================
   MULTER — FILE UPLOAD CONFIGURATION
============================================= */
const storage = multer.diskStorage({
  destination: (req, file, cb) => {
    const jobId = req.jobId || uuidv4();
    req.jobId = jobId;
    const uploadDir = path.join(WORKSPACE_ROOT, jobId, 'uploads');
    fs.mkdirSync(uploadDir, { recursive: true });
    cb(null, uploadDir);
  },
  filename: (req, file, cb) => {
    const safeOriginal = file.originalname.replace(/[^a-zA-Z0-9._-]/g, '_');
    cb(null, safeOriginal);
  }
});

const fileFilter = (req, file, cb) => {
  const allowed = [
    'application/zip',
    'application/x-zip-compressed',
    'application/octet-stream',
    'image/png',
    'image/jpeg',
    'image/webp',
    'text/html',
    'text/css',
    'text/javascript',
    'application/javascript'
  ];
  const ext = path.extname(file.originalname).toLowerCase();
  const allowedExts = ['.zip', '.png', '.jpg', '.jpeg', '.webp', '.html', '.css', '.js'];
  if (allowed.includes(file.mimetype) || allowedExts.includes(ext)) {
    cb(null, true);
  } else {
    cb(new Error(`File type not allowed: ${file.mimetype} (${file.originalname})`), false);
  }
};

const upload = multer({
  storage,
  fileFilter,
  limits: { fileSize: 50 * 1024 * 1024 } // 50MB max
});

const uploadFields = upload.fields([
  { name: 'sourceFile', maxCount: 1 },
  { name: 'iconFile',   maxCount: 1 }
]);

/* =============================================
   MIDDLEWARE — ASSIGN JOB ID BEFORE MULTER
============================================= */
app.use((req, res, next) => {
  if (req.path === '/api/build' && req.method === 'POST') {
    req.jobId = uuidv4();
  }
  next();
});

/* =============================================
   UTILITY FUNCTIONS
============================================= */

/**
 * Recursively copies a directory from src to dest.
 */
function copyDirSync(src, dest) {
  if (!fs.existsSync(dest)) fs.mkdirSync(dest, { recursive: true });
  const entries = fs.readdirSync(src, { withFileTypes: true });
  for (const entry of entries) {
    const srcPath  = path.join(src, entry.name);
    const destPath = path.join(dest, entry.name);
    if (entry.isDirectory()) {
      copyDirSync(srcPath, destPath);
    } else {
      fs.copyFileSync(srcPath, destPath);
    }
  }
}

/**
 * Removes a directory recursively (safe).
 */
function rmDirSafe(dirPath) {
  try {
    if (fs.existsSync(dirPath)) {
      fs.rmSync(dirPath, { recursive: true, force: true });
    }
  } catch (e) {
    console.warn(`[WARN] Could not remove directory: ${dirPath} — ${e.message}`);
  }
}

/**
 * Schedules a workspace for deletion after a delay (ms).
 */
function scheduleCleanup(workspacePath, delayMs = 3600000) {
  setTimeout(() => {
    rmDirSafe(workspacePath);
    console.log(`[CLEANUP] Removed workspace: ${workspacePath}`);
  }, delayMs);
}

/**
 * Schedules a download file for deletion after a delay (ms).
 */
function scheduleFileCleanup(filePath, delayMs = 7200000) {
  setTimeout(() => {
    try {
      if (fs.existsSync(filePath)) fs.unlinkSync(filePath);
      console.log(`[CLEANUP] Removed APK: ${filePath}`);
    } catch (e) {
      console.warn(`[WARN] Could not remove APK: ${filePath}`);
    }
  }, delayMs);
}

/**
 * Updates the build job status in memory.
 */
function updateJob(jobId, fields) {
  const existing = buildJobs.get(jobId) || {};
  buildJobs.set(jobId, { ...existing, ...fields });
}

/**
 * Logs to console with timestamp.
 */
function log(level, msg) {
  const ts = new Date().toISOString();
  console.log(`[${ts}] [${level.toUpperCase()}] ${msg}`);
}

/* =============================================
   SOURCE CODE OBFUSCATION ENGINE
   (Protects HTML/JS from reverse engineering)
============================================= */

/**
 * Wraps JavaScript source in a Base64-encoded self-executing function.
 * This makes the JS unreadable when the APK is decompiled with MT Manager.
 */
function obfuscateJS(jsSource) {
  try {
    const encoded = Buffer.from(jsSource, 'utf8').toString('base64');
    const randomVarA = '_' + crypto.randomBytes(4).toString('hex');
    const randomVarB = '_' + crypto.randomBytes(4).toString('hex');
    const randomVarC = '_' + crypto.randomBytes(4).toString('hex');
    return `(function(){var ${randomVarA}="${encoded}";var ${randomVarB}=atob(${randomVarA});var ${randomVarC}=new Function(${randomVarB});${randomVarC}();})();`;
  } catch (e) {
    log('warn', `JS obfuscation failed, using raw source: ${e.message}`);
    return jsSource;
  }
}

/**
 * Extracts all <script> blocks from HTML, obfuscates them,
 * and inlines them back into the HTML. Also strips comments.
 */
function obfuscateHTML(htmlSource) {
  try {
    // Remove HTML comments (but not conditional comments)
    let processed = htmlSource.replace(/<!--(?!\[if)[\s\S]*?-->/g, '');

    // Extract and obfuscate inline <script> blocks
    processed = processed.replace(
      /<script(?![^>]*src=)([^>]*)>([\s\S]*?)<\/script>/gi,
      (match, attrs, jsContent) => {
        if (!jsContent.trim()) return match;
        const obfuscated = obfuscateJS(jsContent.trim());
        return `<script${attrs}>${obfuscated}</script>`;
      }
    );

    // Wrap entire HTML in a Base64 loader for additional protection
    const encoded = Buffer.from(processed, 'utf8').toString('base64');
    const loaderHtml = `<!DOCTYPE html><html><head><meta charset="UTF-8"/></head><body><script>
(function(){
  var _d=atob("${encoded}");
  var _p=new DOMParser();
  var _doc=_p.parseFromString(_d,'text/html');
  document.open();document.write(_d);document.close();
})();
</script></body></html>`;
    return loaderHtml;
  } catch (e) {
    log('warn', `HTML obfuscation failed, using raw source: ${e.message}`);
    return htmlSource;
  }
}

/**
 * Walks the extracted source directory and obfuscates all
 * .html and .js files in-place.
 */
function obfuscateSourceDir(sourceDir) {
  log('info', `Starting source obfuscation in: ${sourceDir}`);
  let htmlCount = 0;
  let jsCount   = 0;

  function walkAndObfuscate(dirPath) {
    const entries = fs.readdirSync(dirPath, { withFileTypes: true });
    for (const entry of entries) {
      const fullPath = path.join(dirPath, entry.name);
      if (entry.isDirectory()) {
        walkAndObfuscate(fullPath);
      } else if (entry.isFile()) {
        const ext = path.extname(entry.name).toLowerCase();
        if (ext === '.html' || ext === '.htm') {
          const original = fs.readFileSync(fullPath, 'utf8');
          const obfuscated = obfuscateHTML(original);
          fs.writeFileSync(fullPath, obfuscated, 'utf8');
          htmlCount++;
          log('info', `Obfuscated HTML: ${entry.name}`);
        } else if (ext === '.js') {
          const original = fs.readFileSync(fullPath, 'utf8');
          const obfuscated = obfuscateJS(original);
          fs.writeFileSync(fullPath, obfuscated, 'utf8');
          jsCount++;
          log('info', `Obfuscated JS: ${entry.name}`);
        }
      }
    }
  }

  walkAndObfuscate(sourceDir);
  log('info', `Obfuscation complete. HTML: ${htmlCount}, JS: ${jsCount}`);
}

/* =============================================
   ANDROID PROJECT CUSTOMIZATION
============================================= */

/**
 * Replaces the app_name in strings.xml with the user-provided app name.
 */
function setAppName(projectDir, appName) {
  const stringsXml = path.join(projectDir, 'app', 'src', 'main', 'res', 'values', 'strings.xml');
  if (!fs.existsSync(stringsXml)) {
    log('warn', `strings.xml not found at: ${stringsXml}`);
    return;
  }
  let content = fs.readFileSync(stringsXml, 'utf8');
  // Replace any existing app_name value
  content = content.replace(
    /<string name="app_name">([^<]*)<\/string>/,
    `<string name="app_name">${escapeXml(appName)}</string>`
  );
  fs.writeFileSync(stringsXml, content, 'utf8');
  log('info', `App name set to: ${appName}`);
}

/**
 * Replaces applicationId in app/build.gradle with the user-provided package name.
 */
function setPackageName(projectDir, packageName) {
  const buildGradle = path.join(projectDir, 'app', 'build.gradle');
  if (!fs.existsSync(buildGradle)) {
    log('warn', `build.gradle not found at: ${buildGradle}`);
    return;
  }
  let content = fs.readFileSync(buildGradle, 'utf8');
  content = content.replace(
    /applicationId\s+"([^"]+)"/,
    `applicationId "${packageName}"`
  );
  // Also update namespace if present (AGP 7.0+)
  content = content.replace(
    /namespace\s+"([^"]+)"/,
    `namespace "${packageName}"`
  );
  fs.writeFileSync(buildGradle, content, 'utf8');
  log('info', `Package name set to: ${packageName}`);
}

/**
 * Replaces app version in build.gradle.
 */
function setVersionName(projectDir, versionName) {
  const buildGradle = path.join(projectDir, 'app', 'build.gradle');
  if (!fs.existsSync(buildGradle)) return;
  let content = fs.readFileSync(buildGradle, 'utf8');
  content = content.replace(
    /versionName\s+"([^"]+)"/,
    `versionName "${versionName}"`
  );
  fs.writeFileSync(buildGradle, content, 'utf8');
  log('info', `Version name set to: ${versionName}`);
}

/**
 * Copies the user-provided icon to the Android res/mipmap directories.
 */
function setAppIcon(projectDir, iconFilePath) {
  if (!iconFilePath || !fs.existsSync(iconFilePath)) {
    log('warn', 'No icon file provided or file not found.');
    return;
  }
  const mipmapDirs = [
    'mipmap-mdpi',
    'mipmap-hdpi',
    'mipmap-xhdpi',
    'mipmap-xxhdpi',
    'mipmap-xxxhdpi'
  ];
  for (const dir of mipmapDirs) {
    const destDir = path.join(projectDir, 'app', 'src', 'main', 'res', dir);
    if (fs.existsSync(destDir)) {
      fs.copyFileSync(iconFilePath, path.join(destDir, 'ic_launcher.png'));
      fs.copyFileSync(iconFilePath, path.join(destDir, 'ic_launcher_round.png'));
    }
  }
  log('info', `App icon copied to all mipmap directories.`);
}

/**
 * Writes the advanced status bar config into a JS file that the WebView will load.
 * This file is injected into the web assets directory.
 */
function writeAdvancedConfig(assetsDir, advanced) {
  if (!advanced) return;
  const config = {
    batterySimulation: advanced.batterySimulation || false,
    timerSimulation:   advanced.timerSimulation   || false,
    statusBarColor:    advanced.statusBarColor     || '#000000'
  };
  const configJs = `window.__COREAPK_CONFIG__ = ${JSON.stringify(config)};`;
  const configPath = path.join(assetsDir, 'coreapk_config.js');
  fs.writeFileSync(configPath, configJs, 'utf8');
  log('info', `Advanced config written to assets.`);
}

/**
 * Updates the status bar color in the Android styles.xml.
 */
function setStatusBarColor(projectDir, hexColor) {
  if (!hexColor || !/^#[0-9A-Fa-f]{6}$/.test(hexColor)) return;
  const stylesXml = path.join(projectDir, 'app', 'src', 'main', 'res', 'values', 'styles.xml');
  if (!fs.existsSync(stylesXml)) return;
  let content = fs.readFileSync(stylesXml, 'utf8');
  // Replace colorPrimaryDark (used as status bar color on older API)
  content = content.replace(
    /<item name="colorPrimaryDark">([^<]*)<\/item>/,
    `<item name="colorPrimaryDark">${hexColor}</item>`
  );
  // Also handle statusBarColor
  if (content.includes('android:statusBarColor')) {
    content = content.replace(
      /<item name="android:statusBarColor">([^<]*)<\/item>/,
      `<item name="android:statusBarColor">${hexColor}</item>`
    );
  }
  fs.writeFileSync(stylesXml, content, 'utf8');
  log('info', `Status bar color set to: ${hexColor}`);
}

/**
 * Copies the user's web source files into the Android project's assets/www directory.
 */
function copyWebAssets(sourceDir, projectDir) {
  const assetsWww = path.join(projectDir, 'app', 'src', 'main', 'assets', 'www');
  if (!fs.existsSync(assetsWww)) {
    fs.mkdirSync(assetsWww, { recursive: true });
  }
  copyDirSync(sourceDir, assetsWww);
  log('info', `Web assets copied to: ${assetsWww}`);
  return assetsWww;
}

/**
 * Escapes special characters for XML attribute values.
 */
function escapeXml(str) {
  return String(str || '')
    .replace(/&/g,  '&amp;')
    .replace(/</g,  '&lt;')
    .replace(/>/g,  '&gt;')
    .replace(/"/g,  '&quot;')
    .replace(/'/g,  '&apos;');
}

/* =============================================
   GRADLE BUILD RUNNER
============================================= */

/**
 * Runs `./gradlew assembleDebug` inside the Android project directory.
 * Returns a Promise that resolves with the APK path on success.
 */
function runGradleBuild(projectDir) {
  return new Promise((resolve, reject) => {
    log('info', `Starting Gradle build in: ${projectDir}`);

    // Make gradlew executable
    try {
      fs.chmodSync(path.join(projectDir, 'gradlew'), 0o755);
    } catch (e) {
      log('warn', `Could not chmod gradlew: ${e.message}`);
    }

    const env = {
      ...process.env,
      ANDROID_HOME,
      ANDROID_SDK_ROOT: ANDROID_HOME,
      JAVA_HOME: process.env.JAVA_HOME || '/usr/lib/jvm/java-17-openjdk-amd64',
      PATH: `${process.env.PATH}:${ANDROID_HOME}/tools:${ANDROID_HOME}/tools/bin:${ANDROID_HOME}/platform-tools`
    };

    const gradleProcess = exec(
      './gradlew assembleDebug --no-daemon --stacktrace',
      {
        cwd: projectDir,
        env,
        timeout: 600000,     // 10 minutes max
        maxBuffer: 10 * 1024 * 1024 // 10MB output buffer
      },
      (error, stdout, stderr) => {
        if (error) {
          log('error', `Gradle build failed: ${error.message}`);
          log('error', `STDOUT: ${stdout.slice(-3000)}`);
          log('error', `STDERR: ${stderr.slice(-3000)}`);
          return reject(new Error(`Gradle build failed: ${error.message}`));
        }
        log('info', `Gradle build stdout (tail): ${stdout.slice(-1000)}`);

        // Find the generated APK
        const apkPath = path.join(
          projectDir, 'app', 'build', 'outputs', 'apk', 'debug', 'app-debug.apk'
        );
        if (fs.existsSync(apkPath)) {
          log('info', `APK built successfully: ${apkPath}`);
          resolve(apkPath);
        } else {
          // Try to find any .apk in the build output
          const altPath = findFileRecursive(
            path.join(projectDir, 'app', 'build', 'outputs'),
            '.apk'
          );
          if (altPath) {
            log('info', `APK found at alt path: ${altPath}`);
            resolve(altPath);
          } else {
            reject(new Error('Gradle succeeded but APK file not found in build output.'));
          }
        }
      }
    );

    gradleProcess.stdout && gradleProcess.stdout.on('data', data => {
      process.stdout.write(`[GRADLE] ${data}`);
    });
    gradleProcess.stderr && gradleProcess.stderr.on('data', data => {
      process.stderr.write(`[GRADLE-ERR] ${data}`);
    });
  });
}

/**
 * Recursively finds the first file with a given extension.
 */
function findFileRecursive(dir, ext) {
  if (!fs.existsSync(dir)) return null;
  const entries = fs.readdirSync(dir, { withFileTypes: true });
  for (const entry of entries) {
    const fullPath = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      const result = findFileRecursive(fullPath, ext);
      if (result) return result;
    } else if (entry.isFile() && entry.name.endsWith(ext)) {
      return fullPath;
    }
  }
  return null;
}

/* =============================================
   CORE BUILD PIPELINE
============================================= */

/**
 * The full async build pipeline:
 * 1. Prepare workspace
 * 2. Extract source ZIP (or use raw files)
 * 3. Obfuscate HTML/JS source
 * 4. Clone Android template & customize
 * 5. Run Gradle
 * 6. Move APK to downloads
 * 7. Cleanup workspace
 */
async function runBuildPipeline(jobId, params) {
  const {
    appName,
    packageName,
    version,
    advanced,
    mode,
    sourceFilePath,
    htmlCode,
    cssCode,
    jsCode,
    iconFilePath
  } = params;

  const workspaceDir = path.join(WORKSPACE_ROOT, jobId);
  const sourceExtractDir = path.join(workspaceDir, 'source');
  const projectDir = path.join(workspaceDir, 'android_project');

  try {
    updateJob(jobId, { status: 'building', step: 'extracting' });

    // STEP 1: Prepare source directory
    fs.mkdirSync(sourceExtractDir, { recursive: true });

    if (mode === 'file' && sourceFilePath) {
      const ext = path.extname(sourceFilePath).toLowerCase();
      if (ext === '.zip') {
        log('info', `[${jobId}] Extracting ZIP: ${sourceFilePath}`);
        const zip = new AdmZip(sourceFilePath);
        zip.extractAllTo(sourceExtractDir, true);
        log('info', `[${jobId}] ZIP extracted to: ${sourceExtractDir}`);
      } else {
        // Single HTML/CSS/JS file — copy directly
        fs.copyFileSync(sourceFilePath, path.join(sourceExtractDir, path.basename(sourceFilePath)));
        log('info', `[${jobId}] Single file copied: ${path.basename(sourceFilePath)}`);
      }
    } else {
      // Code mode: write individual files
      if (htmlCode) {
        fs.writeFileSync(path.join(sourceExtractDir, 'index.html'), htmlCode, 'utf8');
      }
      if (cssCode) {
        fs.writeFileSync(path.join(sourceExtractDir, 'style.css'), cssCode, 'utf8');
      }
      if (jsCode) {
        fs.writeFileSync(path.join(sourceExtractDir, 'script.js'), jsCode, 'utf8');
      }
      // If HTML embeds CSS/JS, link them properly
      if (htmlCode && cssCode && !htmlCode.includes('style.css')) {
        let html = fs.readFileSync(path.join(sourceExtractDir, 'index.html'), 'utf8');
        if (!html.includes('<link') && html.includes('</head>')) {
          html = html.replace('</head>', '<link rel="stylesheet" href="style.css"/></head>');
          fs.writeFileSync(path.join(sourceExtractDir, 'index.html'), html, 'utf8');
        }
      }
      if (htmlCode && jsCode && !htmlCode.includes('script.js')) {
        let html = fs.readFileSync(path.join(sourceExtractDir, 'index.html'), 'utf8');
        if (!html.includes('script.js') && html.includes('</body>')) {
          html = html.replace('</body>', '<script src="script.js"></script></body>');
          fs.writeFileSync(path.join(sourceExtractDir, 'index.html'), html, 'utf8');
        }
      }
      log('info', `[${jobId}] Code files written to source dir.`);
    }

    // STEP 2: Obfuscate source code (HTML + JS protection)
    updateJob(jobId, { step: 'obfuscating' });
    log('info', `[${jobId}] Starting source code obfuscation…`);
    obfuscateSourceDir(sourceExtractDir);

    // STEP 3: Clone Android template project
    updateJob(jobId, { step: 'preparing_android' });
    log('info', `[${jobId}] Cloning Android template to: ${projectDir}`);
    if (!fs.existsSync(ANDROID_TEMPLATE)) {
      throw new Error(`Android template not found at: ${ANDROID_TEMPLATE}. Please ensure the template is present in the Docker image.`);
    }
    copyDirSync(ANDROID_TEMPLATE, projectDir);

    // STEP 4: Copy obfuscated web assets into Android project
    const assetsWwwDir = copyWebAssets(sourceExtractDir, projectDir);

    // STEP 5: Write advanced config (battery/timer simulation)
    if (advanced) {
      writeAdvancedConfig(assetsWwwDir, advanced);
    }

    // STEP 6: Customize Android project
    updateJob(jobId, { step: 'customizing' });
    setAppName(projectDir, appName || 'CoreApk App');
    setPackageName(projectDir, packageName || 'com.coreapk.generatedapp');
    setVersionName(projectDir, version || '1.0.0');
    if (iconFilePath) setAppIcon(projectDir, iconFilePath);
    if (advanced && advanced.statusBarColor) {
      setStatusBarColor(projectDir, advanced.statusBarColor);
    }

    // STEP 7: Run Gradle build
    updateJob(jobId, { step: 'gradle_build' });
    log('info', `[${jobId}] Running Gradle assembleDebug…`);
    const builtApkPath = await runGradleBuild(projectDir);

    // STEP 8: Move APK to downloads directory with unique name
    updateJob(jobId, { step: 'finalizing' });
    const safeAppName = (appName || 'app').replace(/[^a-zA-Z0-9_-]/g, '_').toLowerCase();
    const apkFileName = `${safeAppName}_${jobId.slice(0, 8)}.apk`;
    const finalApkPath = path.join(DOWNLOADS_DIR, apkFileName);
    fs.copyFileSync(builtApkPath, finalApkPath);
    log('info', `[${jobId}] APK moved to downloads: ${finalApkPath}`);

    const apkStats = fs.statSync(finalApkPath);

    // Schedule cleanup
    scheduleCleanup(workspaceDir, 60 * 60 * 1000);        // workspace after 1 hour
    scheduleFileCleanup(finalApkPath, 2 * 60 * 60 * 1000); // APK after 2 hours

    updateJob(jobId, {
      status: 'done',
      step: 'complete',
      apkName: apkFileName,
      apkPath: finalApkPath,
      apkSize: apkStats.size,
      apkDownloadUrl: `/api/download/${jobId}`,
      completedAt: Date.now()
    });

    log('info', `[${jobId}] Build pipeline completed successfully.`);

  } catch (err) {
    log('error', `[${jobId}] Build pipeline failed: ${err.message}`);
    updateJob(jobId, {
      status: 'error',
      step: 'failed',
      error: err.message,
      failedAt: Date.now()
    });
    scheduleCleanup(workspaceDir, 30 * 60 * 1000); // cleanup failed workspace after 30 min
  }
}

/* =============================================
   API ROUTES
============================================= */

// Health check
app.get('/', (req, res) => {
  res.json({
    service: 'CoreApk Build Engine',
    version: '1.0.0',
    status: 'running',
    timestamp: new Date().toISOString()
  });
});

app.get('/health', (req, res) => {
  res.json({
    status: 'ok',
    uptime: process.uptime(),
    memory: process.memoryUsage(),
    activeJobs: buildJobs.size,
    timestamp: new Date().toISOString()
  });
});

/* ─────────────────────────────────────────────
   POST /api/build
   Accepts multipart/form-data with:
     - sourceFile (optional zip/html)
     - iconFile   (optional image)
     - appName    (string)
     - packageName (string)
     - version    (string)
     - advanced   (JSON string)
     - mode       (string: 'code' | 'file')
     - html       (string, if mode=code)
     - css        (string, if mode=code)
     - js         (string, if mode=code)
   Returns { jobId, status }
───────────────────────────────────────────── */
app.post('/api/build', (req, res, next) => {
  // Inject jobId before multer processes files
  req.jobId = req.jobId || uuidv4();
  next();
}, uploadFields, async (req, res) => {
  const jobId = req.jobId;

  try {
    // Parse request body
    const {
      appName     = 'CoreApk App',
      packageName = 'com.coreapk.generatedapp',
      version     = '1.0.0',
      mode        = 'code',
      html        = '',
      css         = '',
      js          = '',
      uid         = '',
      projectId   = ''
    } = req.body;

    let advanced = null;
    if (req.body.advanced) {
      try {
        advanced = JSON.parse(req.body.advanced);
      } catch {
        advanced = null;
      }
    }

    // Validate package name
    if (!/^[a-z][a-z0-9_]*(\.[a-z][a-z0-9_]*)+$/.test(packageName)) {
      return res.status(400).json({
        success: false,
        error: `Invalid package name: "${packageName}". Must follow Android convention (e.g. com.example.myapp).`
      });
    }

    // Validate app name
    if (!appName.trim()) {
      return res.status(400).json({ success: false, error: 'appName is required.' });
    }

    // Extract file paths
    const sourceFilePath = req.files?.sourceFile?.[0]?.path || null;
    const iconFilePath   = req.files?.iconFile?.[0]?.path   || null;

    // Validate that we have actual source content
    if (mode === 'file' && !sourceFilePath) {
      return res.status(400).json({ success: false, error: 'sourceFile is required when mode is "file".' });
    }
    if (mode === 'code' && !html.trim()) {
      return res.status(400).json({ success: false, error: 'HTML code is required when mode is "code".' });
    }

    // Initialize job
    updateJob(jobId, {
      jobId,
      status: 'queued',
      step: 'queued',
      appName,
      packageName,
      version,
      uid,
      projectId,
      createdAt: Date.now()
    });

    log('info', `[${jobId}] Build job created: ${appName} (${packageName})`);

    // Respond immediately — build runs async
    res.status(202).json({
      success: true,
      jobId,
      status: 'building',
      message: `Build started for "${appName}". Poll /api/status/${jobId} for progress.`
    });

    // Run build pipeline asynchronously (non-blocking)
    runBuildPipeline(jobId, {
      appName,
      packageName,
      version,
      advanced,
      mode,
      sourceFilePath,
      htmlCode: html,
      cssCode:  css,
      jsCode:   js,
      iconFilePath
    }).catch(err => {
      log('error', `[${jobId}] Unhandled pipeline error: ${err.message}`);
      updateJob(jobId, { status: 'error', error: err.message });
    });

  } catch (err) {
    log('error', `[${jobId}] /api/build handler error: ${err.message}`);
    updateJob(jobId, { status: 'error', error: err.message });
    res.status(500).json({ success: false, error: err.message });
  }
});

/* ─────────────────────────────────────────────
   GET /api/status/:jobId
   Returns current build status for a job.
───────────────────────────────────────────── */
app.get('/api/status/:jobId', (req, res) => {
  const { jobId } = req.params;
  const job = buildJobs.get(jobId);
  if (!job) {
    return res.status(404).json({ success: false, error: `Job not found: ${jobId}` });
  }
  res.json({
    success: true,
    jobId,
    status:  job.status,
    step:    job.step,
    error:   job.error || null,
    apkName: job.apkName || null,
    apkDownloadUrl: job.apkDownloadUrl || null,
    apkSize: job.apkSize || null,
    createdAt:   job.createdAt,
    completedAt: job.completedAt || null
  });
});

/* ─────────────────────────────────────────────
   GET /api/download/:jobId
   Streams the APK file to the client.
───────────────────────────────────────────── */
app.get('/api/download/:jobId', (req, res) => {
  const { jobId } = req.params;
  const job = buildJobs.get(jobId);

  if (!job) {
    return res.status(404).json({ success: false, error: 'Build job not found.' });
  }
  if (job.status !== 'done') {
    return res.status(409).json({ success: false, error: `Build is not complete. Current status: ${job.status}` });
  }
  if (!job.apkPath || !fs.existsSync(job.apkPath)) {
    return res.status(410).json({ success: false, error: 'APK file no longer available. It may have been cleaned up.' });
  }

  const fileName = job.apkName || 'app-debug.apk';
  res.setHeader('Content-Type', 'application/vnd.android.package-archive');
  res.setHeader('Content-Disposition', `attachment; filename="${fileName}"`);
  res.setHeader('Content-Length', fs.statSync(job.apkPath).size);
  res.setHeader('Cache-Control', 'no-store');

  const fileStream = fs.createReadStream(job.apkPath);
  fileStream.on('error', err => {
    log('error', `File stream error for ${jobId}: ${err.message}`);
    if (!res.headersSent) {
      res.status(500).json({ success: false, error: 'Failed to stream APK file.' });
    }
  });
  fileStream.pipe(res);

  log('info', `[${jobId}] APK download started: ${fileName}`);
});

/* ─────────────────────────────────────────────
   GET /api/jobs (admin debug endpoint)
   Lists all active jobs (remove in production).
───────────────────────────────────────────── */
app.get('/api/jobs', (req, res) => {
  const jobs = [];
  buildJobs.forEach((job, id) => {
    jobs.push({
      jobId: id,
      status: job.status,
      step: job.step,
      appName: job.appName,
      createdAt: job.createdAt,
      completedAt: job.completedAt || null
    });
  });
  jobs.sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0));
  res.json({ success: true, totalJobs: jobs.length, jobs });
});

/* =============================================
   GLOBAL ERROR HANDLER
============================================= */
app.use((err, req, res, next) => {
  log('error', `Unhandled error: ${err.message}`);
  res.status(err.status || 500).json({
    success: false,
    error: err.message || 'Internal Server Error'
  });
});

/* =============================================
   404 HANDLER
============================================= */
app.use((req, res) => {
  res.status(404).json({ success: false, error: `Route not found: ${req.method} ${req.path}` });
});

/* =============================================
   PERIODIC JOB CLEANUP
   Removes jobs older than 6 hours from memory
============================================= */
setInterval(() => {
  const SIX_HOURS = 6 * 60 * 60 * 1000;
  const now = Date.now();
  let cleaned = 0;
  buildJobs.forEach((job, id) => {
    if (job.createdAt && (now - job.createdAt) > SIX_HOURS) {
      buildJobs.delete(id);
      cleaned++;
    }
  });
  if (cleaned > 0) {
    log('info', `[PERIODIC_CLEANUP] Removed ${cleaned} stale job(s) from memory.`);
  }
}, 60 * 60 * 1000); // runs every hour

/* =============================================
   GRACEFUL SHUTDOWN
============================================= */
process.on('SIGTERM', () => {
  log('info', 'SIGTERM received. Shutting down gracefully…');
  process.exit(0);
});

process.on('SIGINT', () => {
  log('info', 'SIGINT received. Shutting down…');
  process.exit(0);
});

process.on('uncaughtException', (err) => {
  log('error', `Uncaught Exception: ${err.message}\n${err.stack}`);
});

process.on('unhandledRejection', (reason) => {
  log('error', `Unhandled Rejection: ${reason}`);
});

/* =============================================
   START SERVER
============================================= */
app.listen(PORT, '0.0.0.0', () => {
  log('info', `CoreApk Build Engine running on port ${PORT}`);
  log('info', `ANDROID_HOME: ${ANDROID_HOME}`);
  log('info', `Workspace root: ${WORKSPACE_ROOT}`);
  log('info', `Downloads dir: ${DOWNLOADS_DIR}`);
  log('info', `Android template: ${ANDROID_TEMPLATE}`);
});

module.exports = app;
