package com.github.bitfexl.notammap.notam.extraction;

/**
 * An extraction result, form a "NOTAM" extraction.
 */
public sealed interface ExtractionResult {
    /**
     * A notam extraction result.
     */
    sealed interface NOTAM extends ExtractionResult {
        /**
         * Get the notam as an ICAO compatible raw notam. It may be reconstructed if necessary.
         * If this can absolutely not be done for the given notam, it is ok if this method throws (default).
         * @return The ICAO notam.
         */
        default String getAsICAO() {
            throw new UnsupportedOperationException();
        }

        enum Type {
            AERODROME,
            FIR
        }

        /**
         * A notam as returned by nats ead. The item A is missing and the identifier line is extra.
         * NOTMN, NOTAMC and replaces information is also missing.
         * @param rawNatsEadNOTAM The raw NOTAM as returned in the table.
         * @param heading The heading, includes item A as the part before the first space or ':'.
         * @param identifier The notam identifier, also in the table.
         * @param type The type of notam (extraction type), not necessary for further processing.
         */
        record NatsEad(String rawNatsEadNOTAM, String heading, String identifier, Type type) implements NOTAM {
            @Override
            public String getAsICAO() {
                if (rawNatsEadNOTAM.contains("\r")) {
                    throw new IllegalArgumentException("Unexpected format for Nats Ead Notam, expected no \\r. " + this);
                }

                final StringBuilder icaoFormattedNotam = new StringBuilder();

                final String[] rawNotamParts = rawNatsEadNOTAM.split("\n", 2);

                icaoFormattedNotam.append(identifier)
                        .append("\n")
                        .append(rawNotamParts[0])
                        .append("\n");

                if (rawNotamParts[1].startsWith("B)")) {
                    icaoFormattedNotam.append("A) ").append(heading.split("[ :]", 2)[0]).append(" ");
                } else if (!rawNotamParts[1].startsWith(("A)"))) {
                    throw new IllegalArgumentException("Unexpected format for Nats Ead NOTAM, expected item A or B. " + this);
                }

                icaoFormattedNotam.append(rawNotamParts[1]);

                return icaoFormattedNotam.toString();
            }
        }

        /**
         * An icoa notam as returned by faa notam search.
         * @param rawIcaoNotam The notam.
         */
        record FAA(String rawIcaoNotam) implements NOTAM {
            @Override
            public String getAsICAO() {
                return rawIcaoNotam;
            }
        }
    }

    sealed interface SNOWTAM extends ExtractionResult {
        record NatsEad(String raw, String heading) implements SNOWTAM { }
    }
}
