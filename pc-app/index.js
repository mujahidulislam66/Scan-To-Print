/**
 * Project: Scan to Print — PC Agent
 * Developer: Mujahidul Islam (@mujahidulislam66)
 */

const fs = require("fs");
const os = require("os");
const path = require("path");
const crypto = require("crypto");
const { execSync } = require("child_process");
const axios = require("axios");
const { PDFDocument } = require("pdf-lib");
const { print } = require("pdf-to-printer");

const CONFIG_PATH = path.join(__dirname, "shop-config.json");
const TEMP_DIR = path.join(__dirname, "temp_jobs");
fs.mkdirSync(TEMP_DIR, { recursive: true });

const inFlightJobs = new Set();
let lastSyncedPrintersJson = "";

process.on("unhandledRejection", (reason) => {
  console.error("Unhandled Rejection:", reason?.message || String(reason));
});

process.on("uncaughtException", (err) => {
  console.error("Uncaught Exception:", err?.message || String(err));
});

function loadConfig() {
  const defaultConfig = {
    server_url: "http://localhost:4000",
    shop_code: "SH-00001",
    access_key: "",
    printer_name: "",
    pc_id: "",
  };

  let cfg = { ...defaultConfig };

  if (fs.existsSync(CONFIG_PATH)) {
    try {
      const raw = JSON.parse(fs.readFileSync(CONFIG_PATH, "utf8"));
      cfg = { ...cfg, ...raw };
    } catch {
      cfg = { ...defaultConfig };
    }
  }

  cfg.server_url = String(cfg.server_url || defaultConfig.server_url).trim().replace(/\/+$/, "");
  cfg.shop_code = String(cfg.shop_code || defaultConfig.shop_code).trim().toUpperCase();
  cfg.access_key = String(cfg.access_key || "").trim();

  if (!cfg.pc_id || !String(cfg.pc_id).trim()) {
    const hostPart = String(os.hostname() || "PC")
      .replace(/[^a-zA-Z0-9_-]/g, "")
      .toUpperCase();
    const randPart = crypto.randomBytes(3).toString("hex").toUpperCase();
    cfg.pc_id = `${hostPart}-${randPart}`;
    fs.writeFileSync(CONFIG_PATH, JSON.stringify(cfg, null, 2), "utf8");
  } else {
    cfg.pc_id = String(cfg.pc_id).trim().toUpperCase();
  }

  return cfg;
}

function saveConfig(cfg) {
  fs.writeFileSync(CONFIG_PATH, JSON.stringify(cfg, null, 2), "utf8");
}

function detectAllActivePrinters() {
  try {
    const psCommand =
      "Get-Printer | Where-Object { $_.WorkOffline -ne$true } | Select-Object -ExpandProperty Name | ConvertTo-Json -Compress";
    const output = execSync(
      `powershell -NoProfile -NonInteractive -Command "${psCommand}"`,
      { encoding: "utf8" }
    ).trim();

    if (!output) return [];
    const parsed = JSON.parse(output);
    const arr = Array.isArray(parsed) ? parsed : [parsed];
    return arr
      .map((name) => String(name || "").trim())
      .filter(Boolean)
      .filter(
        (name) =>
          !/onenote|microsoft print to pdf|microsoft xps document writer|fax|anydesk/i.test(
            name
          )
      );
  } catch (err) {
    console.error("Printer auto-detect error:", err?.message || String(err));
    return [];
  }
}

async function syncPrintersAuto(cfg, force = false) {
  const printers = detectAllActivePrinters();
  const currentJson = JSON.stringify(printers);

  if (!force && currentJson === lastSyncedPrintersJson) {
    return;
  }

  try {
    const res = await axios.post(`${cfg.server_url}/api/pc/printers`, {
      shop_code: cfg.shop_code,
      access_key: cfg.access_key,
      printers,
      pc_id: cfg.pc_id,
    });

    lastSyncedPrintersJson = currentJson;
    console.log("Auto-synced printers to dashboard:", printers.join(" | ") || "None");

    if (res.data && res.data.selected_printer !== undefined) {
      const serverPrinter = res.data.selected_printer || "";
      if (serverPrinter !== cfg.printer_name) {
        cfg.printer_name = serverPrinter;
        saveConfig(cfg);
        console.log("Selected printer from dashboard:", cfg.printer_name || "Default");
      }
    }
  } catch (err) {
    console.error("Printer sync error:", err?.message || String(err));
  }
}

function isPngBuffer(buf) {
  return (
    buf &&
    buf.length >= 8 &&
    buf[0] === 0x89 &&
    buf[1] === 0x50 &&
    buf[2] === 0x4e &&
    buf[3] === 0x47
  );
}

function isJpgBuffer(buf) {
  return buf && buf.length >= 2 && buf[0] === 0xff && buf[1] === 0xd8;
}

async function convertImageToPdf(imagePath, ext) {
  const imgBytes = fs.readFileSync(imagePath);
  const pdfDoc = await PDFDocument.create();
  const page = pdfDoc.addPage([595.28, 841.89]);

  let embedded;
  if (isPngBuffer(imgBytes) || ext === "png") {
    try {
      embedded = await pdfDoc.embedPng(imgBytes);
    } catch {
      embedded = await pdfDoc.embedJpg(imgBytes);
    }
  } else if (isJpgBuffer(imgBytes)) {
    try {
      embedded = await pdfDoc.embedJpg(imgBytes);
    } catch {
      embedded = await pdfDoc.embedPng(imgBytes);
    }
  } else {
    try {
      embedded = await pdfDoc.embedPng(imgBytes);
    } catch {
      embedded = await pdfDoc.embedJpg(imgBytes);
    }
  }

  const margin = 24;
  const maxW = page.getWidth() - margin * 2;
  const maxH = page.getHeight() - margin * 2;
  const scale = Math.min(maxW / embedded.width, maxH / embedded.height);
  const w = embedded.width * scale;
  const h = embedded.height * scale;

  page.drawImage(embedded, {
    x: (page.getWidth() - w) / 2,
    y: (page.getHeight() - h) / 2,
    width: w,
    height: h,
  });

  const outPdf = imagePath.replace(/\.[^.]+$/, "") + "_converted.pdf";
  const pdfBytes = await pdfDoc.save();
  fs.writeFileSync(outPdf, pdfBytes);
  return outPdf;
}

async function reportJobStatus(cfg, jobId, status) {
  await axios.post(`${cfg.server_url}/api/pc/printed`, {
    shop_code: cfg.shop_code,
    access_key: cfg.access_key,
    job_id: jobId,
    pc_id: cfg.pc_id,
    status,
  });
}

function cleanupTempFiles(files) {
  for (const f of files) {
    if (f && fs.existsSync(f)) {
      try {
        fs.unlinkSync(f);
      } catch {
        // ignore cleanup error
      }
    }
  }
}

async function printApprovedJob(cfg, job, targetPrinter) {
  if (!job || !job.id || inFlightJobs.has(job.id)) return;
  inFlightJobs.add(job.id);

  const fileExt = String(job.file_ext || "").toLowerCase();
  const rawFile = path.join(TEMP_DIR, `${job.id}.${fileExt || "pdf"}`);
  let convertedPdf = null;

  try {
    const response = await axios.get(`${cfg.server_url}/api/pc/file/${job.id}`, {
      params: {
        shop_code: cfg.shop_code,
        access_key: cfg.access_key,
        pc_id: cfg.pc_id,
      },
      responseType: "arraybuffer",
    });

    fs.writeFileSync(rawFile, Buffer.from(response.data));

    let printableFile = rawFile;
    if (["jpg", "jpeg", "png"].includes(fileExt)) {
      convertedPdf = await convertImageToPdf(rawFile, fileExt);
      printableFile = convertedPdf;
    }

    const printOptions = {
      copies: Math.max(1, Number(job.copies || 1)),
    };
    if (targetPrinter) {
      printOptions.printer = targetPrinter;
    }

    console.log(`Printing on [${targetPrinter || "Default"}]: ${job.original_name}`);
    await print(printableFile, printOptions);

    await reportJobStatus(cfg, job.id, "printed");
    console.log(`Printed & cleaned up: ${job.original_name} (${job.copies} copies)`);
  } catch (err) {
    const errMsg = err?.message || String(err);
    console.error(`Print failed for [${job.original_name}]: ${errMsg}`);

    try {
      await reportJobStatus(cfg, job.id, "failed");
      console.log(`Marked job as failed (server file kept): ${job.original_name}`);
    } catch (markErr) {
      console.error("Failed to update job status:", markErr?.message || String(markErr));
    }
  } finally {
    cleanupTempFiles([rawFile, convertedPdf]);
    inFlightJobs.delete(job.id);
  }
}

async function startAgent() {
  const cfg = loadConfig();
  console.log("PC Agent ID:", cfg.pc_id);
  console.log("Shop Code:", cfg.shop_code);

  if (!cfg.access_key) {
    console.log("ERROR: access_key missing in shop-config.json. Add valid access_key and restart.");
    return;
  }

  await syncPrintersAuto(cfg, true);
  setInterval(() => syncPrintersAuto(cfg, false), 10000);

  let isPolling = false;
  setInterval(async () => {
    if (isPolling) return;
    isPolling = true;
    try {
      const res = await axios.get(`${cfg.server_url}/api/pc/approved-jobs`, {
        params: {
          shop_code: cfg.shop_code,
          access_key: cfg.access_key,
          pc_id: cfg.pc_id,
        },
      });

      if (!res.data.canPrint) {
        if (res.data.reason) {
          console.log(`Printing paused (${res.data.reason}) on PC [${cfg.pc_id}]`);
        }
        return;
      }

      const activePrinter = res.data.selectedPrinter || cfg.printer_name || "";
      if (activePrinter && activePrinter !== cfg.printer_name) {
        cfg.printer_name = activePrinter;
        saveConfig(cfg);
        console.log("Printer updated from dashboard:", activePrinter);
      }

      const jobs = res.data.jobs || [];
      for (const job of jobs) {
        await printApprovedJob(cfg, job, activePrinter);
      }
    } catch (err) {
      console.error("Polling/Print error:", err?.message || String(err));
    } finally {
      isPolling = false;
    }
  }, 5000);
}

startAgent();