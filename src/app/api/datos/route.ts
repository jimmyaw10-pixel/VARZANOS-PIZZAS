import { NextResponse } from "next/server";
import { authorizeDatosRequest } from "@/lib/datos-access";
import { listActiveSubscriptions, listDatosHistory } from "@/lib/datos-store";

export async function GET(request: Request) {
  const auth = authorizeDatosRequest(request);
  if (!auth.ok) {
    return NextResponse.json({ error: auth.error }, { status: auth.status });
  }

  try {
    const [records, subscriptions] = await Promise.all([
      listDatosHistory(),
      listActiveSubscriptions(),
    ]);
    return NextResponse.json({
      source: "data/datos.json",
      count: records.length,
      records,
      subscriptions,
      activeSubscriptions: subscriptions.length,
    });
  } catch (error) {
    const message =
      error instanceof Error ? error.message : "No se pudieron leer los datos guardados.";
    return NextResponse.json({ error: message, records: [], subscriptions: [] }, { status: 502 });
  }
}