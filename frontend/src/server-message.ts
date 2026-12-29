/** The server words errors for logs and API clients. People get these instead.
 * Text the server already writes for people passes through unchanged. */
const known: Readonly<Record<string, string>> = {
  "internal storage error": "Noko gjekk gale på tenaren. Prøv igjen om litt.",
  "chat service unavailable": "Sprøyt er ikkje tilgjengeleg akkurat no. Prøv igjen om litt.",
  "permission denied": "Du har ikkje tilgang til dette.",
  "resource not found": "Dette finst ikkje lenger, eller du har ikkje tilgang til det.",
  "resource conflict": "Dette er endra sidan du opna det. Hent det på nytt og prøv igjen.",
  "events are disabled for this channel": "Arrangement er slått av i denne kanalen.",
  "media storage budget is full": "Det er ikkje plass til fleire filer akkurat no.",
  "could not read media": "Fila kunne ikkje lesast. Prøv ei anna fil.",
  "missing media file": "Vel ei fil før du lastar opp.",
  "Could not read reference image.": "Referansebiletet kunne ikkje lesast. Prøv eit anna bilete.",
  "This image has already been posted.": "Dette biletet er alt posta.",
  "reaction emoji is not supported": "Denne emojien kan ikkje brukast som reaksjon.",
  "circle name must contain 1 to 120 characters": "Kretsnamnet må ha mellom 1 og 120 teikn.",
  "handle can only contain letters, numbers, '.', '-' and '_'": "Brukarnamnet kan berre ha bokstavar, tal, punktum, bindestrek og understrek."
};

const patterns: ReadonlyArray<readonly [RegExp, string]> = [
  [/^[a-z ]+ cannot be empty$/u, "Feltet kan ikkje vere tomt."],
  [/^[a-z ]+ cannot exceed \d+ bytes$/u, "Teksten er for lang. Gjer han kortare og prøv igjen."],
  [/^(?:invalid [a-z ]+|[a-z ]+ must be a UUID)$/iu, "Førespurnaden var ikkje gyldig. Last sida på nytt og prøv igjen."]
];

export function serverMessage(text: string | null | undefined, status?: number): string {
  const message = text?.trim() ?? "";
  // A proxy answers for a stopped server with a whole page or an empty body.
  if (!message || message.startsWith("<"))
    return `Noko gjekk gale på tenaren${status ? ` (HTTP ${status})` : ""}. Prøv igjen om litt.`;
  return known[message] ?? patterns.find(([pattern]) => pattern.test(message))?.[1] ?? message;
}
