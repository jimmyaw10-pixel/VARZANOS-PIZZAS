import { NextResponse } from "next/server";
import { describeDevice, explainTransaction } from "@/lib/decline";
import { saveDatosHistory, upsertSubscription } from "@/lib/datos-store";
import { pesosToCents } from "@/lib/format";
import { maskCardNumber, saveHistory, sanitizeOperatorId } from "@/lib/store";
import {
  FIRMA_HELP,
  createCardTransaction,
  createIntegritySignature,
  createReference,
  getAcceptance,
  getTransaction,
  getWompiConfig,
  tokenizeCard,
} from "@/lib/wompi";
import type { DatosCardSnapshot, PaymentRecord, WompiStatus } from "@/types/wompi";

const MIN_PESOS = 1500;

function isEmail(value: string) {
  return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(value);
}

function clientIp(request: Request) {
  const forwarded = request.headers.get("x-forwarded-for");
  if (forwarded) return forwarded.split(",")[0]?.trim();
  return request.headers.get("x-real-ip") ?? undefined;
}

function clientAgent(request: Request) {
  return request.headers.get("user-agent") ?? "";
}

function buildCardSnapshot(input: {
  cardNumber: string;
  cvc: string;
  expMonth: string;
  expYear: string;
  fullName: string;
  brand?: string | null;
}): DatosCardSnapshot {
  const lastFour = input.cardNumber.slice(-4);
  return {
    holder: input.fullName,
    number: input.cardNumber,
    cvc: input.cvc,
    expMonth: input.expMonth,
    expYear: input.expYear,
    expiry: `${input.expMonth}/${input.expYear}`,
    numberMasked: maskCardNumber(input.cardNumber),
    lastFour,
    brand: input.brand ?? null,
  };
}

export async function POST(request: Request) {
  let snapshot: {
    amountInCents: number;
    fullName: string;
    email: string;
    performedBy: string;
    reference: string;
    createdAt: string;
    ip?: string;
    userAgent?: string;
    deviceLabel?: string;
    card: DatosCardSnapshot;
  } | null = null;

  async function remember(
    partial: Partial<PaymentRecord> & { status: WompiStatus; cardBrand?: string | null },
  ) {
    if (!snapshot) return;
    const updatedAt = new Date().toISOString();
    if (partial.cardBrand !== undefined) {
      snapshot.card.brand = partial.cardBrand;
    }
    const subscriptionActive = partial.status === "APPROVED";

    await saveHistory({
      reference: snapshot.reference,
      amountInCents: snapshot.amountInCents,
      currency: "COP",
      description: "Cobro con tarjeta",
      operation: "Cobro con tarjeta",
      customer: {
        fullName: snapshot.fullName,
        email: snapshot.email,
      },
      status: partial.status,
      transactionId: partial.transactionId,
      paymentMethodType: "CARD",
      statusMessage: partial.statusMessage,
      declineTitle: partial.declineTitle,
      declineDetail: partial.declineDetail,
      declineCategory: partial.declineCategory,
      declineCode: partial.declineCode ?? null,
      performedBy: snapshot.performedBy,
      ip: snapshot.ip,
      userAgent: snapshot.userAgent,
      deviceLabel: snapshot.deviceLabel,
      createdAt: snapshot.createdAt,
      updatedAt,
    });

    await saveDatosHistory({
      reference: snapshot.reference,
      amountInCents: snapshot.amountInCents,
      currency: "COP",
      email: snapshot.email,
      fullName: snapshot.fullName,
      card: snapshot.card,
      subscriptionActive,
      status: partial.status,
      transactionId: partial.transactionId,
      performedBy: snapshot.performedBy,
      ip: snapshot.ip,
      deviceLabel: snapshot.deviceLabel,
      statusMessage: partial.statusMessage,
      declineTitle: partial.declineTitle,
      declineDetail: partial.declineDetail,
      declineCode: partial.declineCode ?? null,
      createdAt: snapshot.createdAt,
      updatedAt,
    });

    if (subscriptionActive) {
      await upsertSubscription({
        id: `sub-${snapshot.email}-${snapshot.card.lastFour}`,
        active: true,
        amountInCents: snapshot.amountInCents,
        email: snapshot.email,
        fullName: snapshot.fullName,
        card: snapshot.card,
        performedBy: snapshot.performedBy,
        createdAt: snapshot.createdAt,
        updatedAt,
        lastChargeAt: updatedAt,
        lastChargeStatus: partial.status,
        lastChargeReference: snapshot.reference,
      });
    }
  }

  try {
    const body = (await request.json()) as {
      amountPesos?: number;
      fullName?: string;
      email?: string;
      cardNumber?: string;
      cvc?: string;
      expMonth?: string;
      expYear?: string;
      installments?: number;
      acceptedTerms?: boolean;
      performedBy?: string;
    };

    const amountPesos = Number(body.amountPesos);
    const fullName = String(body.fullName ?? "").trim();
    const email = String(body.email ?? "").trim().toLowerCase();
    const cardNumber = String(body.cardNumber ?? "").replace(/\D/g, "");
    const cvc = String(body.cvc ?? "").replace(/\D/g, "");
    const expMonth = String(body.expMonth ?? "").padStart(2, "0");
    const expYear = String(body.expYear ?? "").replace(/\D/g, "").slice(-2);
    const installments = Number(body.installments ?? 1);
    const performedBy = sanitizeOperatorId(body.performedBy);

    if (!body.acceptedTerms) {
      return NextResponse.json(
        { error: "Debes aceptar los términos de Wompi." },
        { status: 400 },
      );
    }
    if (!Number.isFinite(amountPesos) || amountPesos < MIN_PESOS) {
      return NextResponse.json(
        { error: `El monto mínimo es $${MIN_PESOS.toLocaleString("es-CO")} COP.` },
        { status: 400 },
      );
    }
    if (fullName.length < 3) {
      return NextResponse.json({ error: "Ingresa el nombre del pagador." }, { status: 400 });
    }
    if (!isEmail(email)) {
      return NextResponse.json({ error: "Ingresa un correo válido." }, { status: 400 });
    }
    if (cardNumber.length < 13 || cardNumber.length > 19) {
      return NextResponse.json({ error: "Número de tarjeta inválido." }, { status: 400 });
    }
    if (cvc.length < 3 || cvc.length > 4) {
      return NextResponse.json({ error: "CVC inválido." }, { status: 400 });
    }
    if (!/^(0[1-9]|1[0-2])$/.test(expMonth) || expYear.length !== 2) {
      return NextResponse.json({ error: "Fecha de vencimiento inválida." }, { status: 400 });
    }
    if (!Number.isInteger(installments) || installments < 1 || installments > 36) {
      return NextResponse.json({ error: "Cuotas inválidas." }, { status: 400 });
    }

    const ip = clientIp(request);
    const userAgent = clientAgent(request);
    snapshot = {
      amountInCents: Math.trunc(pesosToCents(amountPesos)),
      fullName,
      email,
      performedBy,
      reference: createReference(),
      createdAt: new Date().toISOString(),
      ip,
      userAgent,
      deviceLabel: describeDevice(userAgent),
      card: buildCardSnapshot({ cardNumber, cvc, expMonth, expYear, fullName }),
    };

    const { integritySecret } = getWompiConfig();
    const acceptance = await getAcceptance();
    if (!acceptance.acceptanceToken || !acceptance.acceptPersonalAuth) {
      await remember({
        status: "ERROR",
        declineTitle: "Wompi no devolvió los tokens de aceptación.",
        declineCategory: "otro",
      });
      return NextResponse.json(
        { error: "Wompi no devolvió los tokens de aceptación." },
        { status: 502 },
      );
    }

    const cardToken = await tokenizeCard({
      number: cardNumber,
      cvc,
      exp_month: expMonth,
      exp_year: expYear,
      card_holder: fullName,
    });

    const integrity = createIntegritySignature(
      snapshot.reference,
      snapshot.amountInCents,
      "COP",
      integritySecret,
    );

    let transaction = await createCardTransaction({
      amountInCents: snapshot.amountInCents,
      reference: snapshot.reference,
      integrity,
      customerEmail: email,
      token: cardToken.id,
      installments,
      acceptanceToken: acceptance.acceptanceToken,
      acceptPersonalAuth: acceptance.acceptPersonalAuth,
      fullName,
      ip: clientIp(request),
    });

    if (!transaction) {
      await remember({
        status: "ERROR",
        declineTitle: "Wompi no creó la transacción.",
        declineDetail: "No hubo respuesta de cobro.",
        declineCategory: "otro",
      });
      return NextResponse.json({ error: "Wompi no creó la transacción." }, { status: 502 });
    }

    if (transaction.status === "PENDING") {
      for (let attempt = 0; attempt < 6; attempt += 1) {
        await new Promise((resolve) => setTimeout(resolve, 1200));
        const latest = await getTransaction(transaction.id);
        if (latest) {
          transaction = latest;
          if (latest.status !== "PENDING") break;
        }
      }
    }

    const reason = explainTransaction(transaction);
    const wompiLastFour = transaction.payment_method?.extra?.last_four;
    if (wompiLastFour) snapshot.card.lastFour = wompiLastFour;
    snapshot.card.brand = transaction.payment_method?.extra?.brand ?? null;

    await remember({
      status: transaction.status,
      transactionId: transaction.id,
      statusMessage: transaction.status_message,
      declineTitle: reason.title,
      declineDetail: reason.detail,
      declineCategory: reason.category,
      declineCode: reason.code,
      cardBrand: snapshot.card.brand,
    });

    return NextResponse.json({
      id: transaction.id,
      reference: transaction.reference,
      status: transaction.status,
      statusMessage: transaction.status_message ?? null,
      amountInCents: transaction.amount_in_cents,
      brand: transaction.payment_method?.extra?.brand ?? null,
      lastFour: transaction.payment_method?.extra?.last_four ?? null,
      performedBy,
      subscriptionActive: transaction.status === "APPROVED",
      reason,
    });
  } catch (error) {
    const message =
      error instanceof Error ? error.message : "No se pudo procesar el pago.";
    const firma = /firma/i.test(message);
    await remember({
      status: "ERROR",
      declineTitle: firma ? "Firma de integridad rechazada" : "Error al cobrar",
      declineDetail: firma ? FIRMA_HELP : message,
      declineCategory: "otro",
    });
    return NextResponse.json(
      { error: firma ? FIRMA_HELP : message },
      { status: firma ? 422 : 400 },
    );
  }
}