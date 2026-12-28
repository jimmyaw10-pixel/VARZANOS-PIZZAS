export function datosAccessSecret() {
  return process.env.DATOS_ACCESS_SECRET?.trim() || "";
}

export function authorizeDatosRequest(request: Request) {
  const secret = datosAccessSecret();
  if (!secret) {
    return {
      ok: false as const,
      status: 503,
      error: "El servidor no tiene DATOS_ACCESS_SECRET. Configúrala en Railway para ver datos.html.",
    };
  }

  const header = request.headers.get("x-datos-key")?.trim();
  const url = new URL(request.url);
  const query = url.searchParams.get("clave")?.trim();
  const provided = header || query;

  if (!provided || provided !== secret) {
    return {
      ok: false as const,
      status: 401,
      error: "Clave incorrecta o faltante. Solo datos.html con la clave puede ver estos datos.",
    };
  }

  return { ok: true as const };
}