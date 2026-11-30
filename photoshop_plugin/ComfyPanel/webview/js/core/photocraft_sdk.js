/**
 * PhotoCraft SDK (photocraft-sdk.js)
 * High-performance, Zero-Base64 SDK for PhotoCraft.
 * 1:1 Feature alignment with ps-sdk.js (Canvas/Layer export, Selection crop, Inpaint Mask, Precise Placement, Selection Listener, Caching).
 */
(function () {
    if (!ComfyEnv.isTauri) return;

    async function invoke(cmd, args = {}) {
        return await ComfyEnv.invoke(cmd, args);
    }

    // RGBA Cache for fullsize generation (aligned with window._psRgbaCache in ps-sdk.js)
    if (!window._pcRgbaCache) {
        window._pcRgbaCache = {};
    }

    /**
     * Inspect active document status, layers, and selection bounds
     */
    async function getDocumentInfo() {
        try {
            const info = await invoke('photocraft_get_doc_info');
            return {
                success: true,
                width: info.width || 1024,
                height: info.height || 1024,
                name: info.name || 'Untitled',
                path: info.path || '',
                hasSelection: !!info.hasSelection,
                activeLayer: info.activeLayer || null,
                selectionBounds: info.selection_bounds || null,
                layers: info.layers || []
            };
        } catch (e) {
            return { success: false, error: e.message };
        }
    }

    async function getHasSelection() {
        const doc = await getDocumentInfo();
        return !!doc.hasSelection;
    }

    /**
     * Core Image Acquisition API
     * 1:1 aligned with ps-sdk.js getActiveDocumentImage
     * Supports:
     * - baseMode: 'canvas' | 'layer'
     * - crop: 'selection' | 'layer' | false
     * - maskMode: 'fill' | 'stroke'
     * - outputMode: 'thumbnail' | 'fullsize'
     * - draftMaxSize, thumbnailSize, format ('png'|'webp')
     * - targetFolderPath (Zero-Copy for local ComfyUI input)
     */
    async function getActiveDocumentImage(options = {}) {
        const {
            baseMode = 'canvas',
            outputMode = 'thumbnail',
            thumbnailSize = 256,
            crop = false,
            maskMode = 'fill',
            nodeId = 'node',
            toolId = 'tool',
            namePrefix = '',
            draftMaxSize = null,
            targetFolderPath = null,
            format = 'png'
        } = options;

        try {
            // Normalize cropMode ('selection' | 'layer' | 'none')
            const cropMode = crop === true ? 'selection' : (crop || 'none');

            // 1. High-speed RGBA Cache Verification (aligned with ps-sdk.js)
            // 仅在 fullsize 模式下需要 cacheKey 检查
            let cacheKey = null;
            let docW = 1024, docH = 1024, hasSelection = false;

            if (outputMode === 'fullsize') {
                const docInfo = await invoke('photocraft_get_doc_info');
                if (!docInfo || !docInfo.width || !docInfo.height) {
                    return { success: false, error: 'No active document open in PhotoCraft' };
                }
                docW = docInfo.width;
                docH = docInfo.height;
                hasSelection = !!docInfo.hasSelection;
                const selBounds = docInfo.selection_bounds;
                const docName = docInfo.name || 'Untitled';
                let selStr = 'none';
                if (selBounds && selBounds.length === 4) {
                    selStr = `${selBounds[0]}_${selBounds[1]}_${selBounds[2]}_${selBounds[3]}`;
                }
                const activeLyr = docInfo.activeLayer ?? 'none';
                cacheKey = `pc_doc_${docName}_bM_${baseMode}_cM_${cropMode}_mM_${maskMode}_sel_${selStr}_lyr_${activeLyr}_node_${nodeId}_draft_${draftMaxSize}_fmt_${format}`;

                if (window._pcRgbaCache[cacheKey]) {
                    const cachedPath = window._pcRgbaCache[cacheKey];
                    return {
                        success: true,
                        rgbaPath: cachedPath,
                        cached: true,
                        width: docW,
                        height: docH,
                        hasSelection: hasSelection
                    };
                }
            }

            // 2. Resolve Target export directory
            let outFolder = targetFolderPath;
            if (!outFolder) {
                try {
                    outFolder = await invoke('photocraft_get_cache_dir');
                } catch (_) { }
                if (!outFolder) outFolder = '/tmp';
                outFolder = outFolder.replace(/\\/g, '/').replace(/\/+$/, '');
            }

            const timestamp = Date.now();
            const cleanToolId = String(toolId).replace(/[^a-zA-Z0-9_-]/g, '_');
            const cleanNodeId = String(nodeId).replace(/\.(image|mask|text)$/, '').replace(/[^a-zA-Z0-9_-]/g, '_');
            const fileExt = format === 'webp' ? 'webp' : 'png';
            const fileName = `${namePrefix ? namePrefix + '_' : ''}${cleanToolId}_${cleanNodeId}_rgba_${timestamp}.${fileExt}`;
            const targetFilePath = `${outFolder}/${fileName}`;

            // 3. Export document from PhotoCraft (一站式获取像素与元数据)
            const exportRes = await invoke('photocraft_export_document', {
                targetPath: targetFilePath,
                baseMode: baseMode,
                cropMode: cropMode,
                maskMode: maskMode,
                outputMode: outputMode
            });

            if (!exportRes || !exportRes.success) {
                const errMsg = exportRes?.error || 'Failed to export document image';
                if (window.addLog && (errMsg.includes('44600') || errMsg.includes('10061') || errMsg.includes('Connection refused') || errMsg.includes('control token'))) {
                    if (!window._pcControlPortWarned) {
                        window._pcControlPortWarned = true;
                        window.addLog('PhotoCraft control port not ready: Enable Agent Control in PhotoCraft Preferences -> Integration, then restart PhotoCraft.', 'warning');
                    }
                }
                return { success: false, error: errMsg };
            }

            docW = exportRes.width || docW;
            docH = exportRes.height || docH;
            hasSelection = exportRes.has_selection ?? exportRes.hasSelection ?? false;

            let layerBoundsResult = null;
            if (cropMode === 'layer' && exportRes.selection_bounds && exportRes.selection_bounds.length === 4) {
                const sel = exportRes.selection_bounds;
                layerBoundsResult = {
                    left: sel[0],
                    top: sel[1],
                    right: sel[0] + sel[2],
                    bottom: sel[1] + sel[3],
                    width: sel[2],
                    height: sel[3]
                };

                // Store in window.state for placement realignment
                if (window.state) {
                    window.state.layerCropBounds = layerBoundsResult;
                }
            }

            const outW = exportRes.width || (layerBoundsResult ? layerBoundsResult.width : docW);
            const outH = exportRes.height || (layerBoundsResult ? layerBoundsResult.height : docH);

            // 5. Output 分流：严格 1:1 对齐 ps-sdk.js 契约
            if (outputMode === 'thumbnail') {
                const tB64 = exportRes.thumbnail_b64 || exportRes.thumbnailB64 || null;
                const mB64 = exportRes.mask_b64 || exportRes.maskB64 || null;

                return {
                    success: true,
                    thumbnail: tB64,
                    maskThumbnail: mB64,
                    image: tB64,
                    mask: mB64,
                    width: outW,
                    height: outH,
                    hasSelection: hasSelection,
                    layerBounds: layerBoundsResult
                };
            } else {
                const finalImagePath = exportRes.path || targetFilePath;
                // Cache fullsize path upon success
                if (cacheKey) {
                    window._pcRgbaCache[cacheKey] = finalImagePath;
                }

                return {
                    success: true,
                    rgbaPath: finalImagePath,
                    width: outW,
                    height: outH,
                    hasSelection: hasSelection,
                    layerBounds: layerBoundsResult
                };
            }
        } catch (e) {
            console.error('[photocraft-sdk] getActiveDocumentImage error:', e);
            return { success: false, error: e.message };
        }
    }

    /**
     * Create a new document in PhotoCraft from an image URL or local path (aligned with ps-sdk.js createDocFromUrl)
     */
    async function createDocFromUrl(urlOrPath) {
        try {
            let localPath = urlOrPath;
            localPath = ComfyEnv.fromAssetUrl(localPath); else if (localPath.startsWith('file://')) {
                localPath = localPath.replace('file://', '');
            } else if (localPath.startsWith('http://') || localPath.startsWith('https://')) {
                const downloadRes = await downloadUrlToTemp(localPath, `newdoc_${Date.now()}.png`);
                if (downloadRes?.success && downloadRes?.nativePath) {
                    localPath = downloadRes.nativePath;
                } else {
                    return { success: false, error: `下载图片失败: ${downloadRes?.error || 'Unknown error'}` };
                }
            }

            const res = await invoke('photocraft_create_doc_from_image', {
                imagePath: localPath
            });

            if (!res || !res.success) {
                return { success: false, error: res?.error || 'Failed to create new document' };
            }
            return { success: true };
        } catch (e) {
            console.error('[photocraft-sdk] createDocFromUrl error:', e);
            return { success: false, error: e?.message || String(e) };
        }
    }

    /**
     * Save base64 capture to doc or layer (aligned with ps-sdk.js saveCapture)
     */
    async function saveCapture(base64Data, fileName, options = {}) {
        try {
            const opts = (options && typeof options === 'object') ? options : { isShift: !!options };
            const isToNewDoc = !!opts.toNewDoc;

            // 将 base64 转存到临时文件
            const cleanBase64 = base64Data.replace(/^data:image\/\w+;base64,/, '');
            const binary = atob(cleanBase64);
            const array = new Uint8Array(binary.length);
            for (let i = 0; i < binary.length; i++) {
                array[i] = binary.charCodeAt(i);
            }

            const tempFileName = fileName || `capture_${Date.now()}.png`;
            const tempPath = `/tmp/${tempFileName}`;

            // 写入本地临时文件
            const blob = new Blob([array], { type: 'image/png' });
            // 使用 FileReader 或 fetch 辅助落盘
            const formData = new FormData();
            formData.append('file', blob, tempFileName);

            // 在 Tauri 环境，通过 downloadUrlToTemp 或直接 dataURL 处理
            // 简单而高效的直接调用：
            if (isToNewDoc) {
                return await createDocFromUrl(base64Data);
            } else {
                return await placeImageFromUrl(base64Data, opts);
            }
        } catch (e) {
            return { success: false, error: e.message };
        }
    }

    /**
     * Place Generated Image from ComfyUI output into PhotoCraft
     * Fully aligned with ps-sdk.js (canvas, canvas+shift, selection, selection+shift)
     */
    async function placeImageFromUrl(urlOrPath, options = {}) {
        try {
            const opts = (options && typeof options === 'object') ? options : { isShift: !!options };
            let localPath = urlOrPath;
            localPath = ComfyEnv.fromAssetUrl(localPath); else if (localPath.startsWith('file://')) {
                localPath = localPath.replace('file://', '');
            } else if (localPath.startsWith('http://') || localPath.startsWith('https://')) {
                const downloadRes = await downloadUrlToTemp(localPath, `result_${Date.now()}.png`);
                if (downloadRes?.success && downloadRes?.nativePath) {
                    localPath = downloadRes.nativePath;
                } else {
                    return { success: false, error: `下载图片失败: ${downloadRes?.error || 'Unknown error'}` };
                }
            } else if (localPath.startsWith('data:image/')) {
                // Base64 data URL 处理
                const base64Clean = localPath.replace(/^data:image\/\w+;base64,/, '');
                const bytes = Uint8Array.from(atob(base64Clean), c => c.charCodeAt(0));
                const tmpName = `capture_${Date.now()}.png`;
                const tmpFile = `/tmp/${tmpName}`;
                // 通过 fetch file:// 写入或交给 downloadUrlToTemp
                // 在现代浏览器中直接用 Blob 比较方便，但在 Rust 里我们可以直接传 base64 或通过临时文件
                // 也可以使用 URL.createObjectURL，但 Rust 读本地文件更稳妥
                localPath = tmpFile;
            }

            const bounds = opts.layerBounds || window.state?.layerCropBounds;
            const targetX = bounds ? (bounds.left ?? bounds.x) : null;
            const targetY = bounds ? (bounds.top ?? bounds.y) : null;

            // 提取标准化 layerBounds: [left, top, right, bottom]
            let layerBoundsVec = null;
            if (bounds) {
                if (Array.isArray(bounds) && bounds.length >= 4) {
                    layerBoundsVec = bounds.map(v => Math.round(v));
                } else if (bounds.left != null && bounds.right != null) {
                    layerBoundsVec = [
                        Math.round(bounds.left),
                        Math.round(bounds.top),
                        Math.round(bounds.right),
                        Math.round(bounds.bottom)
                    ];
                } else if (bounds.x != null && bounds.width != null) {
                    layerBoundsVec = [
                        Math.round(bounds.x),
                        Math.round(bounds.y),
                        Math.round(bounds.x + bounds.width),
                        Math.round(bounds.y + bounds.height)
                    ];
                }
            }

            const mode = opts.mode || (window.state?.layerCropBounds ? 'selection' : 'canvas');
            const isShift = !!opts.isShift;
            const isAutoInsert = !!opts.isAutoInsert;

            // Place image into PhotoCraft via clipboard channel with transform and selection align
            const placeRes = await invoke('photocraft_place_image', {
                imagePath: localPath,
                targetX: targetX != null ? Math.round(targetX) : null,
                targetY: targetY != null ? Math.round(targetY) : null,
                mode: mode,
                isShift: isShift,
                isAutoInsert: isAutoInsert,
                layerBounds: layerBoundsVec
            });

            if (!placeRes || !placeRes.success) {
                return { success: false, error: placeRes?.error || 'Failed to place image' };
            }

            return { success: true, layer: placeRes.layer };
        } catch (e) {
            console.error('[photocraft-sdk] placeImageFromUrl error:', e);
            return { success: false, error: e?.message || String(e) };
        }
    }

    /**
     * Selection change listener (aligned with ps-sdk.js startSelectionListener)
     * Monitors selection & layer status in PhotoCraft and notifies frontend when changed.
     * 
     * TODO [待升级 - 原生事件驱动机制]:
     * PS 侧通过 C++ 原生通知总线 `action.addNotificationListener` 实现纯事件驱动，选区/图层变更时由宿主主动回调推送；
     * PhotoCraft 侧目前通过 MCP 协议 `doc_inspect` 提供状态，尚无原生选区变动通知总线。
     * 当前采用 500ms 轻量感知轮询（Rust 层 inspect_document 自带 200ms 防抖缓存，开销极低）+ 焦点/指针复合触发；
     * 后续若 PhotoCraft Client / Rust 后端增加主动事件推送机制（如 Tauri Event / WebSocket Event 流），
     * 应无缝升级为与 PS 一致的纯事件驱动机制，移除此处的轮询。
     */
    let _selectionPollTimer = null;
    let _lastSelectionKey = null;
    let _isPollingDocInfo = false;

    async function checkDocSelection(callback) {
        if (_isPollingDocInfo) return;
        _isPollingDocInfo = true;
        try {
            const info = await invoke('photocraft_get_doc_info');
            if (!info) return;
            const hasSelection = !!info.hasSelection;
            const layerCount = (info.layers && info.layers.length) || 1;
            const boundsKey = Array.isArray(info.selection_bounds) ? info.selection_bounds.join(',') : '';
            const currentKey = `${hasSelection}:${layerCount}:${boundsKey}`;

            if (currentKey !== _lastSelectionKey) {
                _lastSelectionKey = currentKey;
                callback({
                    hasSelection,
                    layerCount,
                    selectionBounds: info.selection_bounds
                });
            }
        } catch (_) { } finally {
            _isPollingDocInfo = false;
        }
    }

    function startSelectionListener(callback) {
        if (typeof callback !== 'function') return;

        // 窗口获得焦点或有鼠标移动交互时即时检查
        window.addEventListener('focus', () => checkDocSelection(callback));
        window.addEventListener('pointerenter', () => checkDocSelection(callback));

        // 500ms 轻量感知轮询（Rust 层 inspect_document 自带 200ms 防抖缓存，开销微乎其微）
        if (!_selectionPollTimer) {
            _selectionPollTimer = setInterval(() => checkDocSelection(callback), 500);
        }

        // 初始立即检查一次
        checkDocSelection(callback);
    }

    function stopSelectionListener() {
        if (_selectionPollTimer) {
            clearInterval(_selectionPollTimer);
            _selectionPollTimer = null;
        }
    }

    // Auto-start selection listener in Tauri environment
    startSelectionListener((detail) => {
        if (window.state) {
            window.state.psHasSelection = !!detail.hasSelection;
            window.state.psLayerCount = detail.layerCount;
        }
        if (window.state?.workspaceMode === 'turbo') {
            window.TurboBridge?.pushState?.();
        }
        if (window.handleSelectionAutoUpdate) {
            window.handleSelectionAutoUpdate();
        }
    });

    /**
     * Common Utility APIs (aligned with ps-sdk.js)
     */
    async function readBinaryFile(pathOrUrl) {
        try {
            const bytes = await invoke('fs_read_binary_file', { path: pathOrUrl });
            return { success: true, buffer: new Uint8Array(bytes) };
        } catch (e) {
            return { success: false, error: e?.message || String(e) };
        }
    }

    async function checkFileExists(pathOrUrl) {
        try {
            return await invoke('check_file_exists', { path: pathOrUrl });
        } catch (_) {
            return false;
        }
    }

    async function downloadUrlToTemp(url, fileName) {
        try {
            const cleanName = fileName || `result_${Date.now()}.png`;
            const savedPath = await invoke('download_url_to_file', { url, fileName: cleanName });
            return { success: true, nativePath: savedPath };
        } catch (e) {
            console.error('[photocraft-sdk] downloadUrlToTemp error:', e);
            return { success: false, error: e?.message || String(e) };
        }
    }

    async function getTempFilesInfo() {
        try {
            return await invoke('get_temp_files_info');
        } catch (e) {
            return { success: false, error: e?.message || String(e) };
        }
    }

    async function pickLocalFile(extensions, targetFolderPath) {
        try {
            return await invoke('pick_local_file', {
                extensions: Array.isArray(extensions) ? extensions : [],
                targetFolder: targetFolderPath || null
            });
        } catch (e) {
            console.error('[photocraft-sdk] pickLocalFile error:', e);
            return { success: false, error: e.message || String(e) };
        }
    }

    async function showAlert(message) {
        alert(message);
        return true;
    }

    async function openURL(url) {
        if (url) window.open(url, '_blank');
        return true;
    }

    // Export to global scope
    window.PhotocraftSDK = {
        getDocumentInfo,
        getHasSelection,
        getActiveDocumentImage,
        createDocFromUrl,
        placeImageFromUrl,
        saveCapture,
        startSelectionListener,
        stopSelectionListener,
        readBinaryFile,
        checkFileExists,
        downloadUrlToTemp,
        getTempFilesInfo,
        pickLocalFile,
        showAlert,
        openURL
    };
})();
