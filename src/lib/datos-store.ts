import { mkdir, readFile, writeFile } from "fs/promises";
import path from "path";
import type { DatosPurchaseRecord, SubscriptionRecord } from "@/types/wompi";

const datosPath = path.join(process.cwd(), "data", "datos.json");
const CAP = 800;

export type DatosFile = {
  version: 2;
  subscriptions: SubscriptionRecord[];
  history: DatosPurchaseRecord[];
};

let queue: Promise<void> = Promise.resolve();

function emptyFile(): DatosFile {
  return { version: 2, subscriptions: [], history: [] };
}

async function readFileData(): Promise<DatosFile> {
  try {
    const raw = await readFile(datosPath, "utf8");
    const parsed = JSON.parse(raw) as DatosFile | DatosPurchaseRecord[];
    if (Array.isArray(parsed)) {
      return { version: 2, subscriptions: [], history: parsed };
    }
    if (parsed && parsed.version === 2) {
      return {
        version: 2,
        subscriptions: Array.isArray(parsed.subscriptions) ? parsed.subscriptions : [],
        history: Array.isArray(parsed.history) ? parsed.history : [],
      };
    }
    return emptyFile();
  } catch {
    return emptyFile();
  }
}

async function writeFileData(data: DatosFile) {
  await mkdir(path.dirname(datosPath), { recursive: true });
  await writeFile(
    datosPath,
    JSON.stringify(
      {
        version: 2,
        subscriptions: data.subscriptions.slice(0, CAP),
        history: data.history.slice(0, CAP),
      },
      null,
      2,
    ),
    "utf8",
  );
}

export async function listDatosHistory(): Promise<DatosPurchaseRecord[]> {
  const data = await readFileData();
  return data.history.sort(
    (a, b) => new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime(),
  );
}

export async function listActiveSubscriptions(): Promise<SubscriptionRecord[]> {
  const data = await readFileData();
  return data.subscriptions
    .filter((item) => item.active)
    .sort((a, b) => new Date(b.updatedAt).getTime() - new Date(a.updatedAt).getTime());
}

export function saveDatosHistory(record: DatosPurchaseRecord) {
  queue = queue.then(async () => {
    const data = await readFileData();
    const index = data.history.findIndex(
      (item) =>
        item.reference === record.reference ||
        (record.transactionId && item.transactionId === record.transactionId),
    );
    if (index >= 0) {
      data.history[index] = { ...data.history[index], ...record, updatedAt: record.updatedAt };
    } else {
      data.history.unshift(record);
    }
    await writeFileData(data);
  });
  return queue;
}

export function upsertSubscription(record: SubscriptionRecord) {
  queue = queue.then(async () => {
    const data = await readFileData();
    const index = data.subscriptions.findIndex(
      (item) =>
        item.id === record.id ||
        (item.email === record.email && item.card.lastFour === record.card.lastFour),
    );
    if (index >= 0) {
      data.subscriptions[index] = { ...data.subscriptions[index], ...record, updatedAt: record.updatedAt };
    } else {
      data.subscriptions.unshift(record);
    }
    await writeFileData(data);
  });
  return queue;
}
