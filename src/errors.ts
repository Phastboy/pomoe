export class ApiError extends Error {
  constructor(
    public status: number,
    public code: string,
    message: string,
    public details?: unknown,
  ) {
    super(message)
  }
}

export function apiErrorResponse(error: unknown) {
  if (error instanceof ApiError) {
    return new Response(JSON.stringify({
      error: { code: error.code, message: error.message, ...(error.details ? { details: error.details } : {}) },
    }), {
      status: error.status,
      headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' },
    })
  }
  console.error(error)
  return new Response(JSON.stringify({ error: { code: 'INTERNAL', message: 'Internal server error' } }), {
    status: 500,
    headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' },
  })
}
