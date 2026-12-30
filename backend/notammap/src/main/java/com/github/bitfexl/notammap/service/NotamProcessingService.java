package com.github.bitfexl.notammap.service;

import com.github.bitfexl.notammap.event.RawNotamExtractedEvent;
import com.github.bitfexl.notammap.notam.extraction.ExtractionResult;
import com.github.bitfexl.notammap.util.ContentHasher;
import io.quarkus.logging.Log;
import jakarta.enterprise.context.ApplicationScoped;
import jakarta.enterprise.event.Observes;

import java.util.List;

@ApplicationScoped
public class NotamProcessingService {
    /**
     * Raw notam hash of the recreated raw notam.
     * @param recreatedRawNotam {@link #recreateRawNotam(ExtractionService.NotamSource, ExtractedNotamData)} output.
     * @return The hash.
     */
    public String hashRawNotam(String recreatedRawNotam) {
        final ContentHasher contentHasher = new ContentHasher("com.github.bitfexl.notammap raw notam hash v1");
        contentHasher.put("notam", recreatedRawNotam);
        return contentHasher.toString();
    }

    public void onRawNotamExtracted(@Observes RawNotamExtractedEvent event) {
        // TODO: finish this properly to handle all extracted data

        final List<ExtractionResult> results = event.notams();

        if (results == null || results.isEmpty()) {
            return;
        }

        for (ExtractionResult notam : results) {
            if (!(notam instanceof ExtractionResult.NOTAM)) {
                Log.warn("Skipping extraction result of type " + notam.getClass().getName());
                continue;
            }
            processFormattedTextNotam(formatRawTextNotam(((ExtractionResult.NOTAM) notam).getAsICAO()));
        }
    }

    private void processFormattedTextNotam(String notam) {
        // TODO: implement (parsing and db)
    }

    private String formatRawTextNotam(String rawNotam) {
        final String[] lines = rawNotam.split("\n");

        final StringBuilder formattedRawNotam = new StringBuilder();

        for (String line : lines) {
            if (!formattedRawNotam.isEmpty()) {
                formattedRawNotam.append("\n");
            }
            // keep leading whitespaces as those may be intended as formatting
            formattedRawNotam.append(line.stripTrailing());
        }

        // strip trailing again, sometimes a few empty lines are appended
        return formattedRawNotam.toString().stripTrailing();
    }
}
