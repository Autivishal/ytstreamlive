require("dotenv").config({ override: true });

const express = require("express");
const path = require("path");
const fs = require("fs");
const os = require("os");
const dns = require("dns");
const crypto = require("crypto");
const ffmpegPath = require("ffmpeg-static");
const { spawn, spawnSync } = require("child_process");
const multer = require("multer");
const { S3Client, GetObjectCommand } = require("@aws-sdk/client-s3");
const { getSignedUrl } = require("@aws-sdk/s3-request-presigner");
const { Upload } = require("@aws-sdk/lib-storage");

// Keep warnings and errors timestamped in PM2 logs for easier incident diagnosis.
for (const method of ["warn", "error"]) {
    const original = console[method].bind(console);
    console[method] = (...args) => original(`[${new Date().toISOString()}]`, ...args);
}

const app = express();
// Log each request path and its outcome; omit query strings to avoid logging secrets.
app.use((req, res, next) => {
    const startedAt = Date.now();
    const requestPath = req.path;
    res.on("finish", () => {
        const durationMs = Date.now() - startedAt;
        if (res.statusCode >= 400 || durationMs >= 1000) {
            console.log(`[HTTP RESPONSE] ${new Date().toISOString()} ${req.method} ${requestPath} ${res.statusCode} ${durationMs}ms`);
        }
    });
    res.on("close", () => {
        if (!res.writableFinished) {
            console.warn(`[HTTP ABORTED] ${req.method} ${requestPath} after ${Date.now() - startedAt}ms`);
        }
    });

    next();
});
app.use(express.json());
app.use(express.static(path.join(__dirname, "public")));

const VIDEO_CACHE_PREFIX = "cache_video_";
const VIDEO_CACHE_SUFFIX = ".mp4";
const VIDEO_CACHE_DIR = process.env.VIDEO_CACHE_DIR
    ? path.resolve(process.env.VIDEO_CACHE_DIR)
    : path.join(__dirname, "cache", "videos");

fs.mkdirSync(VIDEO_CACHE_DIR, { recursive: true });

function isManagedVideoCachePath(filePath) {
    if (typeof filePath !== "string") return false;
    const fileName = path.basename(filePath);
    return path.dirname(path.resolve(filePath)) === VIDEO_CACHE_DIR
        && fileName.startsWith(VIDEO_CACHE_PREFIX)
        && fileName.endsWith(VIDEO_CACHE_SUFFIX);
}

function deleteManagedVideoCache(filePath, reason) {
    if (!isManagedVideoCachePath(filePath)) return;

    fs.unlink(filePath, (unlinkErr) => {
        if (!unlinkErr) {
            console.log(`[VIDEO CACHE CLEANUP] Deleted ${path.basename(filePath)} (${reason}).`);
        } else if (unlinkErr.code !== "ENOENT") {
            console.error(`[VIDEO CACHE CLEANUP ERROR] Could not delete ${filePath}: ${unlinkErr.message}`);
        }
    });
}

function deleteVideoCachesInDirectory(directory, reason) {
    let entries;
    try {
        entries = fs.readdirSync(directory);
    } catch (err) {
        console.error(`[VIDEO CACHE CLEANUP ERROR] Could not read ${directory}: ${err.message}`);
        return;
    }

    let deletedCount = 0;
    for (const entry of entries) {
        if (!entry.startsWith(VIDEO_CACHE_PREFIX) || !entry.endsWith(VIDEO_CACHE_SUFFIX)) continue;
        const filePath = path.join(directory, entry);
        try {
            fs.unlinkSync(filePath);
            deletedCount++;
        } catch (err) {
            if (err.code !== "ENOENT") {
                console.error(`[VIDEO CACHE CLEANUP ERROR] Could not delete ${filePath}: ${err.message}`);
            }
        }
    }

    if (deletedCount > 0) {
        console.log(`[VIDEO CACHE CLEANUP] Deleted ${deletedCount} cached video file(s) from ${directory} (${reason}).`);
    }
}

function deleteExistingVideoCaches() {
    deleteVideoCachesInDirectory(VIDEO_CACHE_DIR, "existing project cache");
    deleteVideoCachesInDirectory(os.tmpdir(), "legacy /tmp cache");
}

function deleteUnusedVideoCaches(reason) {
    const activeCachePaths = new Set();
    for (const stream of activeStreams.values()) {
        if (isManagedVideoCachePath(stream.resolvedUrl)) {
            activeCachePaths.add(path.resolve(stream.resolvedUrl));
        }
    }

    for (const [cachePath, count] of stoppingCacheCounts.entries()) {
        if (count > 0) activeCachePaths.add(cachePath);
    }

    let entries;
    try {
        entries = fs.readdirSync(VIDEO_CACHE_DIR);
    } catch (err) {
        console.error(`[VIDEO CACHE CLEANUP ERROR] Could not scan ${VIDEO_CACHE_DIR}: ${err.message}`);
        return;
    }

    let deletedCount = 0;
    for (const entry of entries) {
        if (!entry.startsWith(VIDEO_CACHE_PREFIX) || !entry.endsWith(VIDEO_CACHE_SUFFIX)) continue;
        const filePath = path.join(VIDEO_CACHE_DIR, entry);
        if (activeCachePaths.has(path.resolve(filePath))) continue;
        try {
            fs.unlinkSync(filePath);
            deletedCount++;
        } catch (err) {
            if (err.code !== "ENOENT") {
                console.error(`[VIDEO CACHE CLEANUP ERROR] Could not delete ${filePath}: ${err.message}`);
            }
        }
    }

    if (deletedCount > 0) {
        console.log(`[VIDEO CACHE CLEANUP] Deleted ${deletedCount} unused cached video file(s) (${reason}).`);
    }
}

// Helper function to resolve S3 URLs into 24-hour Presigned GET URLs for FFmpeg access
async function resolveStreamableUrl(videoUrl) {
    if (!videoUrl) return videoUrl;

    const bucketName = process.env.AWS_BUCKET_NAME;
    const s3Client = getS3Client();
    if (!s3Client || !bucketName) return videoUrl;

    let s3Key = null;
    const trimmedUrl = String(videoUrl).trim();

    if (trimmedUrl.includes("s3.amazonaws.com") || trimmedUrl.includes(".s3.")) {
        try {
            const parsed = new URL(trimmedUrl);
            let keyPath = decodeURIComponent(parsed.pathname);
            if (keyPath.startsWith(`/${bucketName}/`)) {
                keyPath = keyPath.substring(bucketName.length + 2);
            } else if (keyPath.startsWith("/")) {
                keyPath = keyPath.substring(1);
            }
            s3Key = keyPath;
        } catch (e) {
            console.warn("[S3 URL PARSE WARN]", e.message);
        }
    }

    if (s3Key) {
        try {
            console.log(`[AWS S3 PRESIGNED] Generating 24-hour signed URL for FFmpeg to access private key: ${s3Key}`);
            const signedUrl = await getSignedUrl(s3Client, new GetObjectCommand({
                Bucket: bucketName,
                Key: s3Key
            }), { expiresIn: 86400 });
            // Clean query parameters that cause FFmpeg Linux GnuTLS header parsing crashes
            const cleanUrl = signedUrl.replace(/&x-amz-checksum-mode=[^&]*/g, '').replace(/&x-id=[^&]*/g, '');
            return cleanUrl;
        } catch (err) {
            console.error("[AWS S3 PRESIGNED ERROR]", err.message);
        }
    }

    return videoUrl;
}

// Helper to download or stream S3 / HTTP video to local disk cache for 100% reliable FFmpeg streaming
async function prepareLocalVideoFile(videoUrl) {
    if (!videoUrl) return videoUrl;

    const trimmedUrl = String(videoUrl).trim();
    if (!trimmedUrl.startsWith("http://") && !trimmedUrl.startsWith("https://")) {
        return trimmedUrl; // Already a local file path
    }

    const urlHash = crypto.createHash("md5").update(trimmedUrl.split("?")[0]).digest("hex").substring(0, 12);
    const localCachePath = path.join(VIDEO_CACHE_DIR, `cache_video_${urlHash}.mp4`);

    if (fs.existsSync(localCachePath) && fs.statSync(localCachePath).size > 0) {
        const sizeMB = (fs.statSync(localCachePath).size / (1024 * 1024)).toFixed(2);
        console.log(`[VIDEO STREAM CACHE] Reusing existing cached video file (${sizeMB} MB): ${localCachePath}`);
        return localCachePath;
    }

    console.log(`[VIDEO STREAM CACHE] Preparing local stream input file: ${localCachePath}...`);

    const bucketName = process.env.AWS_BUCKET_NAME;
    const s3Client = getS3Client();

    let s3Key = null;
    if (s3Client && bucketName && (trimmedUrl.includes("s3.amazonaws.com") || trimmedUrl.includes(".s3."))) {
        try {
            const parsed = new URL(trimmedUrl);
            let keyPath = decodeURIComponent(parsed.pathname);
            if (keyPath.startsWith(`/${bucketName}/`)) {
                keyPath = keyPath.substring(bucketName.length + 2);
            } else if (keyPath.startsWith("/")) {
                keyPath = keyPath.substring(1);
            }
            s3Key = keyPath;
        } catch (e) {}
    }

    if (s3Key && s3Client && bucketName) {
        try {
            console.log(`[S3 CACHE DOWNLOAD] Fetching object '${s3Key}' directly via AWS S3 SDK to local disk...`);
            const command = new GetObjectCommand({ Bucket: bucketName, Key: s3Key });
            const s3Response = await s3Client.send(command);
            const writeStream = fs.createWriteStream(localCachePath);

            await new Promise((resolve, reject) => {
                s3Response.Body.pipe(writeStream);
                s3Response.Body.on("error", reject);
                writeStream.on("finish", resolve);
                writeStream.on("error", reject);
            });

            const sizeMB = (fs.statSync(localCachePath).size / (1024 * 1024)).toFixed(2);
            console.log(`[S3 CACHE DOWNLOAD SUCCESS] Saved S3 video to local disk (${sizeMB} MB).`);
            return localCachePath;
        } catch (s3DownloadErr) {
            console.warn(`[S3 CACHE DOWNLOAD WARN] Direct S3 download failed (${s3DownloadErr.message}). Falling back to HTTP URL stream...`);
        }
    }

    // Generic HTTP/HTTPS download fallback
    try {
        const presignedUrl = await resolveStreamableUrl(trimmedUrl);
        const httpModule = presignedUrl.startsWith("https") ? require("https") : require("http");

        await new Promise((resolve, reject) => {
            const fileStream = fs.createWriteStream(localCachePath);
            const request = httpModule.get(presignedUrl, (response) => {
                if (response.statusCode >= 300 && response.statusCode < 400 && response.headers.location) {
                    const redirModule = response.headers.location.startsWith("https") ? require("https") : require("http");
                    redirModule.get(response.headers.location, (redirRes) => {
                        redirRes.pipe(fileStream);
                        fileStream.on("finish", resolve);
                        fileStream.on("error", reject);
                    }).on("error", reject);
                } else if (response.statusCode === 200) {
                    response.pipe(fileStream);
                    fileStream.on("finish", resolve);
                    fileStream.on("error", reject);
                } else {
                    reject(new Error(`HTTP Download failed with status ${response.statusCode}`));
                }
            });
            request.on("error", reject);
        });

        const sizeMB = (fs.statSync(localCachePath).size / (1024 * 1024)).toFixed(2);
        console.log(`[HTTP CACHE DOWNLOAD SUCCESS] Saved video to local disk (${sizeMB} MB).`);
        return localCachePath;
    } catch (httpErr) {
        console.error(`[VIDEO CACHE ERROR] Download failed: ${httpErr.message}. Passing original URL to FFmpeg...`);
        deleteManagedVideoCache(localCachePath, "failed download");
        return await resolveStreamableUrl(trimmedUrl);
    }
}

// Multer disk storage configuration supporting up to 5 GB files without OOM issues
const storage = multer.diskStorage({
    destination: (req, file, cb) => {
        cb(null, os.tmpdir());
    },
    filename: (req, file, cb) => {
        const uniqueSuffix = Date.now() + "-" + Math.round(Math.random() * 1E9);
        const sanitized = file.originalname.replace(/[^a-zA-Z0-9.\-_]/g, "_");
        cb(null, `${uniqueSuffix}-${sanitized}`);
    }
});

const upload = multer({
    storage,
    limits: { fileSize: Infinity } // Avoid 32-bit integer overflow truncation in busboy/multer
});

// Helper to construct AWS S3 Client
function getS3Client() {
    const region = process.env.AWS_REGION;
    const accessKeyId = process.env.AWS_ACCESS_KEY_ID;
    const secretAccessKey = process.env.AWS_SECRET_ACCESS_KEY;
    if (!region || !accessKeyId || !secretAccessKey) return null;

    return new S3Client({
        region,
        credentials: { accessKeyId, secretAccessKey }
    });
}

// Helper function to get clean, trimmed expected API Token
function getExpectedToken() {
    return (process.env.API_TOKEN || "").trim();
}

let resolvedFFmpegPath = null;
let ffmpegBinaryLogged = false;

// Determine the most reliable FFmpeg binary executable path
function getExecutableFFmpegPath() {
    if (resolvedFFmpegPath) return resolvedFFmpegPath;
    try {
        const test = spawnSync("ffmpeg", ["-version"]);
        if (test.status === 0) {
            resolvedFFmpegPath = "ffmpeg";
            if (!ffmpegBinaryLogged) {
                console.log("[FFmpeg BINARY] Using system-installed FFmpeg binary.");
                ffmpegBinaryLogged = true;
            }
            return resolvedFFmpegPath;
        }
    } catch (e) {}
    resolvedFFmpegPath = ffmpegPath;
    return resolvedFFmpegPath;
}

// Resolve RTMP domain names into IPv4 addresses using Node.js DNS to prevent static glibc SIGSEGV crashes in FFmpeg static binaries
let resolvedRtmpIp = null;

async function resolveRtmpTargetAddress(streamKey) {
    const rawHost = "a.rtmp.youtube.com";
    let targetIp = resolvedRtmpIp || rawHost;
    try {
        if (!resolvedRtmpIp) {
            const resolved = await dns.promises.lookup(rawHost, { family: 4 });
            if (resolved && resolved.address) {
                resolvedRtmpIp = resolved.address;
                targetIp = resolvedRtmpIp;
                console.log(`[DNS RESOLVE SUCCESS] Resolved YouTube RTMP host '${rawHost}' to IPv4 target: '${targetIp}'`);
            }
        }
    } catch (dnsErr) {
        console.warn(`[DNS RESOLVE WARN] Could not resolve ${rawHost} to IPv4 (${dnsErr.message}). Falling back to domain name.`);
    }
    return `rtmp://${targetIp}/live2/${streamKey.trim()}`;
}


const activeStreams = new Map(); // Key: streamId
const stoppingCacheCounts = new Map();
const MAX_CONCURRENT_STREAMS = 10; // Safety cap for Render Free Tier (512 MB RAM)
const MAX_STREAM_DURATION_MS = 12 * 60 * 60 * 1000; // 12-hour limit per stream
const MAX_FFMPEG_RETRIES = 5;
const INITIAL_FFMPEG_READY_MS = 3000;

function redactUrlForLog(text) {
    return String(text).replace(/(https?:\/\/\S+)\?[^\s]+/g, "$1?[REDACTED]");
}

function isFatalFfmpegInputError(stderr) {
    return /HTTP error (403|404)|Server returned (403|404)|No such file or directory|Invalid data found|Could not find codec parameters|Failed to open.*input|Error opening input.*(403|404)/i.test(stderr);
}

function getFfmpegErrorSummary(stderr) {
    const line = String(stderr).split(/\r?\n/)
        .find(value => /HTTP error (403|404)|Server returned (403|404)|No such file or directory|Invalid data found|Could not find codec parameters|Failed to open.*input|Error opening input/i.test(value));
    return redactUrlForLog(line || "Fatal FFmpeg input error");
}

function logSignificantFfmpegStderr(streamId, line) {
    if (!/(HTTP error|Server returned|Error opening input|Invalid data found|No such file or directory|Could not find codec parameters|Connection refused|Connection timed out|Connection reset|Network is unreachable|Access denied|RTMP|Failed|Unable|Error)/i.test(line)) return;
    console.error(`[FFmpeg STDERR][${streamId}] ${redactUrlForLog(line)}`);
}

function rejectInitialReady(stream, error) {
    if (!stream.initialReadyPending) return;
    stream.initialReadyPending = false;
    if (stream.initialReadyTimer) clearTimeout(stream.initialReadyTimer);
    stream.initialReadyReject(error);
}

function resolveInitialReady(stream) {
    if (!stream.initialReadyPending) return;
    stream.initialReadyPending = false;
    if (stream.initialReadyTimer) clearTimeout(stream.initialReadyTimer);
    stream.retryCount = 0;
    stream.initialReadyResolve();
}

async function refreshRetryUrl(stream) {
    if (!stream.videoUrl || isManagedVideoCachePath(stream.resolvedUrl)) return;
    try {
        const refreshedUrl = await resolveStreamableUrl(stream.videoUrl);
        if (refreshedUrl && refreshedUrl !== stream.resolvedUrl) {
            stream.resolvedUrl = refreshedUrl;
            console.log(`[FFmpeg RETRY][${stream.streamId}] Refreshed stream input URL.`);
        }
    } catch (err) {
        console.warn(`[FFmpeg RETRY WARN][${stream.streamId}] Could not refresh input URL: ${err.message}`);
    }
}

function spawnStreamLoop(streamId) {
    const stream = activeStreams.get(streamId);
    if (!stream || !stream.isStreamActive) return;

    const activeFFmpegPath = getExecutableFFmpegPath();

    const processInstance = spawn(activeFFmpegPath, [
        "-re",
        "-stream_loop", "-1",
        "-i", stream.resolvedUrl,
        "-c", "copy",
        "-flvflags", "no_duration_filesize",
        "-f", "flv",
        stream.rtmpTargetUrl || `rtmp://a.rtmp.youtube.com/live2/${stream.streamKey.trim()}`
    ]);

    stream.ffmpegProcess = processInstance;
    stream.ffmpegStderrBuffer = "";

    if (stream.initialReadyPending) {
        stream.initialReadyTimer = setTimeout(() => {
            resolveInitialReady(stream);
            console.log(`[FFmpeg READY][${streamId}] FFmpeg remained active for ${INITIAL_FFMPEG_READY_MS / 1000}s.`);
        }, INITIAL_FFMPEG_READY_MS);
    }

    processInstance.stderr.on("data", data => {
        const stderrText = data.toString();
        stream.ffmpegStderrBuffer = (stream.ffmpegStderrBuffer + stderrText).slice(-20000);
        for (const line of stderrText.split(/\r?\n/)) {
            if (line.trim()) logSignificantFfmpegStderr(streamId, line.trim());
        }
    });

    processInstance.on("error", err => {
        console.error(`[FFmpeg PROCESS ERROR][${streamId}]`, err);
        if (stream.initialReadyPending) {
            rejectInitialReady(stream, err);
            stopAndRemoveStream(streamId);
        }
    });

    processInstance.on("close", (code, signal) => {
        if (code !== 255 || signal !== null) {
            console.log(`[FFmpeg EXIT][${streamId}] Process exited with code ${code}, signal: ${signal}`);
        }
        const currentStream = activeStreams.get(streamId);
        if (!currentStream) return;

        currentStream.ffmpegProcess = null;
        const fatalInputError = isFatalFfmpegInputError(currentStream.ffmpegStderrBuffer);

        // Auto-restart loop if streaming is active for this stream and not stopped explicitly by user
        if (currentStream.isStreamActive) {
            if (fatalInputError) {
                const fatalSummary = getFfmpegErrorSummary(currentStream.ffmpegStderrBuffer);
                if (currentStream.initialReadyPending) {
                    rejectInitialReady(currentStream, new Error(fatalSummary));
                }
                console.error(`[FFmpeg FATAL][${streamId}] Fatal input error. Stream stopped. ${getFfmpegErrorSummary(currentStream.ffmpegStderrBuffer)}`);
                stopAndRemoveStream(streamId);
                return;
            }

            if (currentStream.initialReadyPending) {
                rejectInitialReady(currentStream, new Error(`FFmpeg exited before readiness (code ${code})`));
                stopAndRemoveStream(streamId);
                return;
            }

            if (currentStream.retryCount >= MAX_FFMPEG_RETRIES) {
                console.error(`[FFmpeg RETRY LIMIT][${streamId}] Retry limit reached (${MAX_FFMPEG_RETRIES}). Stream stopped.`);
                stopAndRemoveStream(streamId);
                return;
            }

            currentStream.retryCount++;
            const retryDelayMs = Math.min(2000 * (2 ** (currentStream.retryCount - 1)), 30000);
            console.warn(`[FFmpeg RETRY][${streamId}] Retry ${currentStream.retryCount}/${MAX_FFMPEG_RETRIES} in ${retryDelayMs / 1000}s.`);
            setTimeout(async () => {
                const retryStream = activeStreams.get(streamId);
                if (!retryStream || !retryStream.isStreamActive) return;
                await refreshRetryUrl(retryStream);
                if (activeStreams.has(streamId) && activeStreams.get(streamId).isStreamActive) {
                    spawnStreamLoop(streamId);
                }
            }, retryDelayMs);
        } else {
            stopAndRemoveStream(streamId);
            console.log(`[FFmpeg STOP][${streamId}] Stream stopped cleanly.`);
        }
    });
}

function stopAndRemoveStream(streamId) {
    const stream = activeStreams.get(streamId);
    if (!stream) return false;

    const cachePath = stream.resolvedUrl;
    const processInstance = stream.ffmpegProcess;
    const managedCachePath = isManagedVideoCachePath(cachePath) ? path.resolve(cachePath) : null;
    const processIsRunning = processInstance
        && processInstance.exitCode === null
        && processInstance.signalCode === null;

    if (processIsRunning && managedCachePath) {
        stoppingCacheCounts.set(managedCachePath, (stoppingCacheCounts.get(managedCachePath) || 0) + 1);
    }

    stream.isStreamActive = false;

    if (stream.durationTimeout) {
        clearTimeout(stream.durationTimeout);
        stream.durationTimeout = null;
    }

    if (processInstance) {
        try {
            processInstance.kill("SIGTERM");
        } catch (e) {
            console.warn(`[STREAM STOP WARN] Failed to terminate FFmpeg process for ${streamId}: ${e.message}`);
        }
    }
    stream.ffmpegProcess = null;

    activeStreams.delete(streamId);
    console.log(`[STREAM REMOVED] Stream ${streamId} successfully terminated and removed.`);

    if (processIsRunning) {
        processInstance.once("close", () => {
            if (managedCachePath) {
                const remainingCount = (stoppingCacheCounts.get(managedCachePath) || 1) - 1;
                if (remainingCount > 0) {
                    stoppingCacheCounts.set(managedCachePath, remainingCount);
                } else {
                    stoppingCacheCounts.delete(managedCachePath);
                }
            }
            deleteUnusedVideoCaches("stream stopped");
        });
    } else {
        deleteUnusedVideoCaches("stream stopped");
    }
    return true;
}

// Endpoint: Upload Video File directly to AWS S3 (Supports up to 5 GB via Multipart Streaming)
app.post("/upload-s3", (req, res, next) => {
    upload.single("videoFile")(req, res, (err) => {
        if (err) {
            console.error("[MULTER ERROR]", err);
            if (err instanceof multer.MulterError) {
                return res.status(400).json({
                    success: false,
                    message: `File upload error: ${err.message}`
                });
            }
            return res.status(500).json({
                success: false,
                message: `Upload processing failed: ${err.message}`
            });
        }
        next();
    });
}, async (req, res) => {
    const token = req.body.token;
    const expectedToken = getExpectedToken();
    const receivedToken = (token || "").trim();

    console.log(`[${new Date().toISOString()}] POST /upload-s3 received.`);

    if (!expectedToken) {
        if (req.file && req.file.path && fs.existsSync(req.file.path)) fs.unlinkSync(req.file.path);
        return res.status(500).json({
            success: false,
            message: "Server configuration error: API_TOKEN is not set in environment."
        });
    }

    if (receivedToken !== expectedToken) {
        if (req.file && req.file.path && fs.existsSync(req.file.path)) fs.unlinkSync(req.file.path);
        return res.status(401).json({
            success: false,
            message: "Invalid token"
        });
    }

    if (!req.file) {
        return res.status(400).json({
            success: false,
            message: "No video file uploaded."
        });
    }

    const FIVE_GB = 5 * 1024 * 1024 * 1024;
    if (req.file.size > FIVE_GB) {
        if (fs.existsSync(req.file.path)) fs.unlinkSync(req.file.path);
        return res.status(400).json({
            success: false,
            message: "File upload error: File size exceeds the maximum allowed limit of 5 GB."
        });
    }

    const bucketName = process.env.AWS_BUCKET_NAME;
    const region = process.env.AWS_REGION;
    const s3 = getS3Client();

    if (!s3 || !bucketName) {
        if (req.file.path && fs.existsSync(req.file.path)) fs.unlinkSync(req.file.path);
        console.error("[AWS S3] Missing environment variables: AWS_ACCESS_KEY_ID, AWS_SECRET_ACCESS_KEY, AWS_REGION, AWS_BUCKET_NAME");
        return res.status(500).json({
            success: false,
            message: "AWS S3 credentials not configured in server environment (.env). Please set AWS_ACCESS_KEY_ID, AWS_SECRET_ACCESS_KEY, AWS_REGION, and AWS_BUCKET_NAME."
        });
    }

    const tempFilePath = req.file.path;

    // Set streaming headers for real-time progress updates to browser
    res.setHeader("Content-Type", "application/x-ndjson");
    res.setHeader("Cache-Control", "no-cache");
    res.setHeader("Connection", "keep-alive");

    const sendEvent = (obj) => {
        if (!res.writableEnded) {
            res.write(JSON.stringify(obj) + "\n");
        }
    };

    try {
        const sanitizedName = req.file.originalname.replace(/[^a-zA-Z0-9.\-_]/g, "_");
        const fileKey = `videos/${Date.now()}_${sanitizedName}`;
        const fileSizeGB = (req.file.size / (1024 * 1024 * 1024)).toFixed(2);
        const fileSizeMB = (req.file.size / (1024 * 1024)).toFixed(2);
        const displaySize = req.file.size >= 1024 * 1024 * 1024 ? `${fileSizeGB} GB` : `${fileSizeMB} MB`;

        console.log(`[AWS S3] Streaming upload for ${req.file.originalname} (${displaySize}) to bucket: ${bucketName}...`);
        sendEvent({ type: "start", message: `Starting streaming upload to AWS S3 (${displaySize})...` });

        const createParallelUploader = (s3ClientInstance) => {
            const uploader = new Upload({
                client: s3ClientInstance,
                params: {
                    Bucket: bucketName,
                    Key: fileKey,
                    Body: fs.createReadStream(tempFilePath),
                    ContentType: req.file.mimetype || "video/mp4"
                },
                partSize: 10 * 1024 * 1024, // 10MB chunk parts
                queueSize: 4,
                leavePartsOnError: false
            });

            let lastPercent = -1;
            uploader.on("httpUploadProgress", (progress) => {
                if (!progress.total) return;
                const percent = Math.floor((progress.loaded / progress.total) * 100);
                if (percent !== lastPercent) {
                    lastPercent = percent;
                    sendEvent({
                        type: "progress",
                        percent,
                        loaded: progress.loaded,
                        total: progress.total
                    });
                }
            });

            return uploader;
        };

        try {
            const parallelUpload = createParallelUploader(s3);
            await parallelUpload.done();
        } catch (initialErr) {
            if (initialErr.message && initialErr.message.includes("addressed using the specified endpoint")) {
                console.warn("[AWS S3] Endpoint redirect detected. Retrying with global S3 endpoint fallback...");
                const fallbackClient = new S3Client({
                    region: "us-east-1",
                    endpoint: "https://s3.amazonaws.com",
                    credentials: {
                        accessKeyId: (process.env.AWS_ACCESS_KEY_ID || "").trim(),
                        secretAccessKey: (process.env.AWS_SECRET_ACCESS_KEY || "").trim()
                    }
                });
                const fallbackUpload = createParallelUploader(fallbackClient);
                await fallbackUpload.done();
            } else {
                throw initialErr;
            }
        }

        const s3Url = (region === "us-east-1")
            ? `https://${bucketName}.s3.amazonaws.com/${fileKey}`
            : `https://${bucketName}.s3.${region}.amazonaws.com/${fileKey}`;

        console.log(`[AWS S3 SUCCESS] File uploaded (${displaySize}) to: ${s3Url}`);

        sendEvent({
            type: "complete",
            success: true,
            message: `Video (${displaySize}) uploaded to AWS S3 successfully!`,
            url: s3Url,
            fileKey
        });
        res.end();
    } catch (err) {
        console.error("[AWS S3 ERROR]", err);
        sendEvent({
            type: "error",
            success: false,
            message: `S3 Upload Error: ${err.message}`
        });
        res.end();
    } finally {
        // Clean up temporary disk file
        if (fs.existsSync(tempFilePath)) {
            fs.unlink(tempFilePath, (unlinkErr) => {
                if (unlinkErr) console.error("[TEMP FILE CLEANUP ERROR]", unlinkErr);
            });
        }
    }
});

app.post("/start-stream", async (req, res) => {
    const { token, videoUrl, streamKey } = req.body;
    const expectedToken = getExpectedToken();
    const receivedToken = (token || "").trim();

    console.log(`[${new Date().toISOString()}] POST /start-stream received.`);

    if (!expectedToken) {
        console.error("ERROR: API_TOKEN is not configured in server environment (.env).");
        return res.status(500).json({
            success: false,
            message: "Server configuration error: API_TOKEN is not set in environment."
        });
    }

    if (receivedToken !== expectedToken) {
        console.warn(`[AUTH FAILED] Received token length: ${receivedToken.length}, Expected token length: ${expectedToken.length}`);
        return res.status(401).json({
            success: false,
            message: "Invalid token"
        });
    }

    if (!streamKey || streamKey.trim().length < 5) {
        console.warn("[START STREAM] Request rejected: YouTube Stream Key is missing or invalid.");
        return res.status(400).json({
            success: false,
            message: "Invalid YouTube Stream Key. Please enter a valid stream key from YouTube Studio."
        });
    }

    const cleanKey = streamKey.trim();

    // Check if a stream with identical streamKey is already running
    for (const [sId, sObj] of activeStreams.entries()) {
        if (sObj.streamKey === cleanKey) {
            console.warn(`[START STREAM] Rejected: Stream key ${sObj.maskedKey} is already streaming.`);
            return res.status(400).json({
                success: false,
                message: `A stream is already active for this YouTube Stream Key (${sObj.maskedKey}).`
            });
        }
    }

    // Safety limit check for Render Free Tier
    if (activeStreams.size >= MAX_CONCURRENT_STREAMS) {
        console.warn(`[START STREAM] Rejected: Max capacity of ${MAX_CONCURRENT_STREAMS} streams reached.`);
        return res.status(400).json({
            success: false,
            message: `Maximum stream capacity reached (${MAX_CONCURRENT_STREAMS} active streams). Stop an existing stream before launching a new one.`
        });
    }

    const streamId = `stream_${Date.now()}_${Math.floor(Math.random() * 1000)}`;
    const resolvedUrl = await prepareLocalVideoFile(videoUrl);
    const rtmpTargetUrl = await resolveRtmpTargetAddress(cleanKey);
    const maskedKey = cleanKey.length > 8 ? cleanKey.substring(0, 4) + "..." + cleanKey.substring(cleanKey.length - 4) : "****";
    let initialReadyResolve;
    let initialReadyReject;
    const initialReadyPromise = new Promise((resolve, reject) => {
        initialReadyResolve = resolve;
        initialReadyReject = reject;
    });

    const durationTimeout = setTimeout(() => {
        console.log(`[FFmpeg TIMEOUT][${streamId}] 12-hour limit reached. Auto-stopping stream.`);
        stopAndRemoveStream(streamId);
    }, MAX_STREAM_DURATION_MS);

    const streamEntry = {
        streamId,
        streamKey: cleanKey,
        maskedKey,
        videoUrl,
        resolvedUrl,
        rtmpTargetUrl,
        ffmpegProcess: null,
        startTime: Date.now(),
        isStreamActive: true,
        durationTimeout,
        retryCount: 0,
        ffmpegStderrBuffer: "",
        initialReadyPromise,
        initialReadyResolve,
        initialReadyReject,
        initialReadyPending: true,
        initialReadyTimer: null
    };

    activeStreams.set(streamId, streamEntry);
    spawnStreamLoop(streamId);

    try {
        await initialReadyPromise;
    } catch (err) {
        if (activeStreams.has(streamId)) stopAndRemoveStream(streamId);
        return res.status(502).json({
            success: false,
            message: `FFmpeg failed to start: ${err.message}`
        });
    }

    res.json({
        success: true,
        message: "Live stream started successfully",
        streamId,
        maskedKey
    });
});

app.post("/stop-stream", (req, res) => {
    const { token, streamId, streamKey, stopAll } = req.body;
    const expectedToken = getExpectedToken();
    const receivedToken = (token || "").trim();

    console.log(`[${new Date().toISOString()}] POST /stop-stream received (streamId: ${streamId || "N/A"}, streamKey: ${streamKey ? "Provided" : "N/A"}).`);

    if (receivedToken !== expectedToken) {
        console.warn(`[AUTH FAILED] Stop stream rejected: Invalid token.`);
        return res.status(401).json({
            success: false,
            message: "Invalid token"
        });
    }

    // Explicit request to stop all streams
    if (stopAll) {
        let stoppedCount = 0;
        for (const sId of Array.from(activeStreams.keys())) {
            if (stopAndRemoveStream(sId)) stoppedCount++;
        }
        return res.json({
            success: true,
            message: `Stopped ${stoppedCount} active stream(s).`
        });
    }

    // 1. Try stopping by streamId if provided
    if (streamId) {
        const stopped = stopAndRemoveStream(streamId);
        if (stopped) {
            return res.json({
                success: true,
                message: `Stream '${streamId}' stopped successfully.`
            });
        }
    }

    // 2. Try stopping by streamKey if provided (or as fallback if streamId not found)
    if (streamKey) {
        const cleanKey = streamKey.trim();
        let targetStreamId = null;
        let targetMaskedKey = "";

        for (const [sId, sObj] of activeStreams.entries()) {
            if (sObj.streamKey === cleanKey) {
                targetStreamId = sId;
                targetMaskedKey = sObj.maskedKey;
                break;
            }
        }

        if (targetStreamId) {
            stopAndRemoveStream(targetStreamId);
            return res.json({
                success: true,
                message: `Stream (${targetMaskedKey}) stopped successfully.`
            });
        }
        return res.status(404).json({
            success: false,
            message: "No active live stream found matching the provided YouTube Stream Key."
        });
    }

    // 3. If streamId was provided but not found and no streamKey provided
    if (streamId) {
        return res.status(404).json({
            success: false,
            message: `Stream with ID '${streamId}' was not found or is no longer active.`
        });
    }

    // 4. If neither streamId nor streamKey was provided:
    // If exactly 1 stream is currently active, stop that single stream for convenience
    if (activeStreams.size === 1) {
        const singleStreamId = Array.from(activeStreams.keys())[0];
        const singleStreamObj = activeStreams.get(singleStreamId);
        const maskedKey = singleStreamObj ? singleStreamObj.maskedKey : singleStreamId;
        stopAndRemoveStream(singleStreamId);
        return res.json({
            success: true,
            message: `Single active stream (${maskedKey}) stopped successfully.`
        });
    }

    if (activeStreams.size === 0) {
        return res.status(400).json({
            success: false,
            message: "No active streams are currently running."
        });
    }

    return res.status(400).json({
        success: false,
        message: "Multiple streams are active. Please specify a YouTube Stream Key or select a specific stream to stop."
    });
});

app.get("/health", (req, res) => {
    const streamsList = [];
    const now = Date.now();

    for (const [sId, sObj] of activeStreams.entries()) {
        const uptimeSeconds = Math.floor((now - sObj.startTime) / 1000);
        streamsList.push({
            streamId: sId,
            maskedKey: sObj.maskedKey,
            videoUrl: sObj.videoUrl,
            uptimeSeconds,
            running: sObj.isStreamActive
        });
    }

    res.json({
        running: activeStreams.size > 0,
        runningCount: activeStreams.size,
        maxLimit: MAX_CONCURRENT_STREAMS,
        streams: streamsList
    });
});

app.get("/ffmpeg-check", (req, res) => {
    const ffmpeg = spawn(ffmpegPath, ["-version"]);

    let output = "";

    ffmpeg.stdout.on("data", data => {
        output += data.toString();
    });

    ffmpeg.stderr.on("data", data => {
        output += data.toString();
    });

    ffmpeg.on("error", err => {
        return res.status(500).json({
            success: false,
            error: err.message
        });
    });

    ffmpeg.on("close", code => {
        res.json({
            success: code === 0,
            ffmpegPath,
            output: output.split("\n")[0]
        });
    });
});

// Global Express JSON Error Handler (catches any unhandled errors and prevents HTML output)
app.use((err, req, res, next) => {
    console.error("[GLOBAL SERVER ERROR]", err);
    res.status(err.status || 500).json({
        success: false,
        message: err.message || "Internal Server Error"
    });
});

app.get("/heartbeat", (req, res) => {
    res.json({
        status: "alive",
        timestamp: new Date().toISOString(),
        activeStreams: activeStreams.size
    });
});

// 14-minute Heartbeat service to prevent Render Free Tier from going to sleep after 15 min of inactivity
function startHeartbeat() {
    const FOURTEEN_MINUTES_MS = 14 * 60 * 1000;

    // First heartbeat after 1 minute, then every 14 minutes continuously
    setTimeout(() => {
        sendHeartbeat();
        setInterval(sendHeartbeat, FOURTEEN_MINUTES_MS);
    }, 60 * 1000);

    function sendHeartbeat() {
        const port = process.env.PORT || 3000;
        const renderUrl = process.env.RENDER_EXTERNAL_URL || "https://ytstreamlive-cqvf.onrender.com";
        const targetUrls = [
            `http://localhost:${port}/heartbeat`,
            `${renderUrl.replace(/\/$/, "")}/heartbeat`
        ];

        targetUrls.forEach(targetUrl => {
            try {
                const httpModule = targetUrl.startsWith("https") ? require("https") : require("http");
                httpModule.get(targetUrl, (res) => {
                    console.log(`[HEARTBEAT SUCCESS] (${new Date().toISOString()}) Pinged ${targetUrl} (HTTP ${res.statusCode})`);
                }).on("error", (err) => {
                    console.warn(`[HEARTBEAT WARN] Heartbeat ping to ${targetUrl} failed: ${err.message}`);
                });
            } catch (e) {
                console.warn(`[HEARTBEAT ERROR] Exception: ${e.message}`);
            }
        });
    }

    console.log("[HEARTBEAT ENGINE] Initialized 14-minute server heartbeat service for Render Free Tier.");
}

app.listen(process.env.PORT || 3000, () => {
    const port = process.env.PORT || 3000;
    const token = getExpectedToken();
    console.log(`Server started on port ${port}`);
    if (token) {
        console.log(`[CONFIG] API_TOKEN loaded (Length: ${token.length} chars)`);
    } else {
        console.warn(`[CONFIG WARNING] API_TOKEN is missing or empty in environment!`);
    }

    deleteExistingVideoCaches();

    // Start 14-minute Heartbeat service
    startHeartbeat();
});