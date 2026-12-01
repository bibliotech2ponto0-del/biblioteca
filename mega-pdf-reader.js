/* BiblioTech — integração experimental MEGAJS + PDF.js.
 * O MEGAJS é uma biblioteca comunitária não oficial. O leitor resolve os caminhos do catálogo nas pastas compartilhadas do MEGA e baixa
 * o PDF para a memória do navegador antes de entregá-lo ao PDF.js.
 */
import { File } from 'https://unpkg.com/megajs/dist/main.browser-es.mjs';
import * as pdfjsLib from 'https://cdn.jsdelivr.net/npm/pdfjs-dist@6.5.438/build/pdf.mjs';

pdfjsLib.GlobalWorkerOptions.workerSrc = 'https://cdn.jsdelivr.net/npm/pdfjs-dist@6.5.438/build/pdf.worker.mjs';

const MAX_TEST_FILE_BYTES = 300 * 1024 * 1024; // proteção de memória para o modo de download integral

// Pastas compartilhadas do MEGA, na mesma ordem confirmada pelo usuário:
// 1) Livros, 2) Mangás, 3) HQs.
const MEGA_LIBRARY_FOLDERS = {
    livros: 'https://mega.nz/folder/OjxFUCCL#N9bsIt_eiAfjhDfUa1OL5w',
    mangas: 'https://mega.nz/folder/rnQXEQSB#VwtPGsJFeLfrM2PIuE7jeQ',
    hq: 'https://mega.nz/folder/rqoTwT6Z#LgpEAM95Vfa1WptmXugHQA'
};
const folderPromises = new Map();
let activeDocument = null;
let activeRenderTask = null;
let currentPage = 1;
let currentScale = 1;
let operationId = 0;
let activeDownloadStream = null;

const el = (id) => document.getElementById(id);
const status = (message) => { if (el('pdf-reader-status')) el('pdf-reader-status').textContent = message; };

function setControls(enabled) {
    ['pdf-reader-prev','pdf-reader-next','pdf-reader-zoom-out','pdf-reader-zoom-in'].forEach(id => {
        const node = el(id);
        if (node) node.disabled = !enabled;
    });
}

function updatePageInfo() {
    if (el('pdf-reader-page')) el('pdf-reader-page').textContent = `Página ${currentPage} / ${activeDocument?.numPages || '—'}`;
    if (el('pdf-reader-zoom')) el('pdf-reader-zoom').textContent = `${Math.round(currentScale * 100)}%`;
    if (el('pdf-reader-prev')) el('pdf-reader-prev').disabled = !activeDocument || currentPage <= 1;
    if (el('pdf-reader-next')) el('pdf-reader-next').disabled = !activeDocument || currentPage >= activeDocument.numPages;
    ['pdf-reader-zoom-out','pdf-reader-zoom-in'].forEach(id => { if (el(id)) el(id).disabled = !activeDocument; });
}

async function renderCurrentPage() {
    if (!activeDocument) return;
    if (activeRenderTask) {
        try { activeRenderTask.cancel(); } catch (_) {}
        activeRenderTask = null;
    }
    const page = await activeDocument.getPage(currentPage);
    const canvas = el('pdf-reader-canvas');
    const context = canvas.getContext('2d', { alpha: false });
    const viewport = page.getViewport({ scale: currentScale });
    // Resolução equilibrada: reduz o custo de renderização em telas de alta densidade.
    let outputScale = Math.min(window.devicePixelRatio || 1, 1.5);
    const maxCanvasPixels = 12_000_000;
    const pagePixels = viewport.width * viewport.height * outputScale * outputScale;
    if (pagePixels > maxCanvasPixels) outputScale *= Math.sqrt(maxCanvasPixels / pagePixels);
    canvas.width = Math.floor(viewport.width * outputScale);
    canvas.height = Math.floor(viewport.height * outputScale);
    canvas.style.width = `${Math.floor(viewport.width)}px`;
    canvas.style.height = `${Math.floor(viewport.height)}px`;
    activeRenderTask = page.render({ canvasContext: context, viewport, transform: outputScale !== 1 ? [outputScale, 0, 0, outputScale, 0, 0] : null });
    await activeRenderTask.promise;
    activeRenderTask = null;
    updatePageInfo();
    status('Documento carregado.');
}

function setDownloadProgress(percent, loaded, total) {
    const wrap = el('pdf-reader-progress-wrap');
    const bar = el('pdf-reader-progress');
    const label = el('pdf-reader-progress-label');
    if (wrap) wrap.hidden = false;
    if (bar) bar.value = Math.max(0, Math.min(100, percent || 0));
    if (label) label.textContent = `${Math.round(percent || 0)}%`;
    if (loaded != null && total) {
        status(`Baixando e descriptografando: ${Math.round(percent)}% (${(loaded / 1048576).toFixed(1)} / ${(total / 1048576).toFixed(1)} MB)`);
    }
}

function normalizePathPart(value) {
    return String(value || '')
        .normalize('NFD').replace(/[\u0300-\u036f]/g, '')
        .toLocaleLowerCase('pt-BR').trim();
}

function getLibraryFolderKey(path) {
    const first = normalizePathPart(String(path).replace(/\\/g, '/').split('/')[0]);
    if (first === 'livros') return 'livros';
    if (first === 'mangas') return 'mangas';
    if (first === 'hq' || first === 'hqs') return 'hq';
    return null;
}

async function loadSharedFolder(folderKey) {
    if (!folderPromises.has(folderKey)) {
        const promise = (async () => {
            const url = MEGA_LIBRARY_FOLDERS[folderKey];
            if (!url) throw new Error(`Pasta do MEGA não configurada: ${folderKey}`);
            const folder = File.fromURL(url);
            folder.api.userAgent = null;
            await folder.loadAttributes();
            if (!Array.isArray(folder.children)) {
                throw new Error(`Não foi possível listar os arquivos da pasta ${folderKey} no MEGA.`);
            }
            return folder;
        })();
        folderPromises.set(folderKey, promise);
        promise.catch(() => folderPromises.delete(folderKey));
    }
    return folderPromises.get(folderKey);
}

async function findFileByRelativePath(folder, relativePath) {
    const parts = String(relativePath).replace(/\\/g, '/').split('/').filter(Boolean);
    let current = folder;
    for (const part of parts) {
        if (!Array.isArray(current.children)) {
            if (current.directory && typeof current.loadAttributes === 'function') await current.loadAttributes();
        }
        const children = current.children || [];
        const wanted = normalizePathPart(part);
        let match = children.find(item => normalizePathPart(item.name) === wanted);
        if (!match && parts.indexOf(part) === parts.length - 1) {
            // Fallback seguro: nome-base só é aceito quando é único na pasta atual.
            const candidates = children.filter(item => normalizePathPart(item.name) === wanted);
            if (candidates.length === 1) match = candidates[0];
        }
        if (!match) return null;
        current = match;
    }
    return current && !current.directory ? current : null;
}

async function resolveMegaFile(sourcePath) {
    const value = String(sourcePath || '');
    if (value.startsWith('https://mega.nz/file/') || value.startsWith('https://www.mega.nz/file/')) {
        const directFile = File.fromURL(value);
        directFile.api.userAgent = null;
        await directFile.loadAttributes();
        return directFile;
    }

    const normalized = value.replace(/\\/g, '/').replace(/^\.\//, '');
    const folderKey = getLibraryFolderKey(normalized);
    if (!folderKey) {
        throw new Error(`O caminho "${value}" não pertence às pastas configuradas do MEGA (livros, mangás ou hq).`);
    }
    const relativePath = normalized.split('/').slice(1).join('/');
    if (!relativePath) throw new Error(`O caminho do PDF está incompleto: ${value}`);

    status(`Localizando ${relativePath} na pasta ${folderKey} do MEGA...`);
    const folder = await loadSharedFolder(folderKey);
    const file = await findFileByRelativePath(folder, relativePath);
    if (!file) {
        throw new Error(`Não encontrei "${relativePath}" na pasta compartilhada de ${folderKey}. Confira se o nome e as subpastas no MEGA correspondem ao catálogo.`);
    }
    return file;
}

function downloadMegaFile(file, thisOperation) {
    return new Promise((resolve, reject) => {
        const chunks = [];
        let received = 0;
        let settled = false;
        const stream = file.download({
            maxConnections: 6,
            initialChunkSize: 256 * 1024,
            chunkSizeIncrement: 128 * 1024,
            maxChunkSize: 1024 * 1024
        });
        activeDownloadStream = stream;
        const finish = (error, result) => {
            if (settled) return;
            settled = true;
            if (activeDownloadStream === stream) activeDownloadStream = null;
            if (error) reject(error); else resolve(result);
        };
        stream.on('data', chunk => {
            if (thisOperation !== operationId) {
                try { stream.destroy(); } catch (_) {}
                return finish(new Error('Leitura cancelada.'));
            }
            const part = chunk instanceof Uint8Array ? chunk : new Uint8Array(chunk);
            chunks.push(part);
            received += part.byteLength;
        });
        stream.on('progress', info => {
            if (thisOperation !== operationId) return;
            const total = info?.bytesTotal || file.size || 0;
            const loaded = info?.bytesLoaded || received;
            const percent = total ? (loaded / total) * 100 : 0;
            setDownloadProgress(percent, loaded, total);
        });
        stream.on('error', error => finish(error));
        stream.on('end', () => {
            if (thisOperation !== operationId) return finish(new Error('Leitura cancelada.'));
            const data = new Uint8Array(received);
            let offset = 0;
            for (const chunk of chunks) { data.set(chunk, offset); offset += chunk.byteLength; }
            setDownloadProgress(100, received, file.size || received);
            finish(null, data);
        });
    });
}

async function openPdf(url) {
    const thisOperation = ++operationId;
    closeDocument();
    currentPage = 1;
    currentScale = 1;
    setControls(false);
    if (el('pdf-reader-canvas')) {
        const ctx = el('pdf-reader-canvas').getContext('2d');
        ctx.clearRect(0, 0, el('pdf-reader-canvas').width, el('pdf-reader-canvas').height);
    }
    const progressWrap = el('pdf-reader-progress-wrap');
    if (progressWrap) progressWrap.hidden = true;
    setDownloadProgress(0);
    status('Conectando ao MEGA e verificando o arquivo...');

    try {
        const file = await resolveMegaFile(url);
        if (thisOperation !== operationId) return;
        if (!file.size) throw new Error('O MEGA não informou o tamanho do arquivo.');
        if (file.size > MAX_TEST_FILE_BYTES) {
            const sizeMB = (file.size / 1024 / 1024).toFixed(1);
            throw new Error(`Este PDF tem ${sizeMB} MB. O protótipo inicial limita o teste a 300 MB para evitar travamentos. Precisaremos implementar leitura por intervalos para arquivos maiores.`);
        }
        if (file.name && !file.name.toLowerCase().endsWith('.pdf')) {
            throw new Error(`O arquivo recebido (${file.name}) não parece ser um PDF.`);
        }
        status(`Arquivo identificado (${(file.size / 1024 / 1024).toFixed(1)} MB). Iniciando download otimizado...`);
        const data = await downloadMegaFile(file, thisOperation);
        if (thisOperation !== operationId) return;
        status('Download concluído. O PDF.js está preparando a primeira página...');
        const loadingTask = pdfjsLib.getDocument({ data });
        const pdf = await loadingTask.promise;
        if (thisOperation !== operationId) { await pdf.destroy(); return; }
        activeDocument = pdf;
        const progressWrap = el('pdf-reader-progress-wrap');
        if (progressWrap) progressWrap.hidden = true;
        setControls(true);
        await renderCurrentPage();
    } catch (error) {
        if (thisOperation !== operationId) return;
        console.error('[BiblioTech PDF]', error);
        status(`Não foi possível abrir este PDF: ${error?.message || 'erro desconhecido'}`);
        setControls(false);
    }
}

function closeDocument() {
    if (activeDownloadStream) { try { activeDownloadStream.destroy(); } catch (_) {} activeDownloadStream = null; }
    if (activeRenderTask) { try { activeRenderTask.cancel(); } catch (_) {} activeRenderTask = null; }
    if (activeDocument) { activeDocument.destroy().catch(() => {}); activeDocument = null; }
}

function closePdf() {
    operationId++;
    closeDocument();
    setControls(false);
    status('Leitor fechado.');
    const canvas = el('pdf-reader-canvas');
    if (canvas) { const ctx = canvas.getContext('2d'); ctx.clearRect(0, 0, canvas.width, canvas.height); canvas.width = 0; canvas.height = 0; }
    updatePageInfo();
}

el('pdf-reader-prev')?.addEventListener('click', async () => { if (activeDocument && currentPage > 1) { currentPage--; status('Renderizando página...'); try { await renderCurrentPage(); } catch (e) { if (e?.name !== 'RenderingCancelledException') status('Erro ao renderizar a página.'); } } });
el('pdf-reader-next')?.addEventListener('click', async () => { if (activeDocument && currentPage < activeDocument.numPages) { currentPage++; status('Renderizando página...'); try { await renderCurrentPage(); } catch (e) { if (e?.name !== 'RenderingCancelledException') status('Erro ao renderizar a página.'); } } });
el('pdf-reader-zoom-out')?.addEventListener('click', async () => { if (activeDocument) { currentScale = Math.max(.5, currentScale - .15); status('Atualizando zoom...'); try { await renderCurrentPage(); } catch (_) {} } });
el('pdf-reader-zoom-in')?.addEventListener('click', async () => { if (activeDocument) { currentScale = Math.min(2.5, currentScale + .15); status('Atualizando zoom...'); try { await renderCurrentPage(); } catch (_) {} } });

window.BibliotechPdfReader = { open: openPdf, close: closePdf };
