package com.maple.api;

import io.micrometer.tracing.Span;
import io.micrometer.tracing.Tracer;
import jakarta.servlet.FilterChain;
import jakarta.servlet.ServletException;
import jakarta.servlet.http.HttpServletRequest;
import jakarta.servlet.http.HttpServletResponse;
import java.io.IOException;
import java.util.regex.Matcher;
import java.util.regex.Pattern;
import org.springframework.stereotype.Component;
import org.springframework.web.filter.OncePerRequestFilter;

/**
 * Connects backend spans to the Journey session. The browser SDK adds the session to calls to your own backends
 * ({@code X-Journey-Session}, and W3C {@code baggage: journey.session_id=...}) together with {@code traceparent}.
 * Spring's tracing continues that trace; this filter adds the session id and the HTTP details Journey shows.
 *
 * <p>Runs inside Spring's server observation, so {@link Tracer#currentSpan()} is the request's server span.
 */
@Component
public class SessionFilter extends OncePerRequestFilter {
    /** The span attribute Journey ingest reads the session id from. */
    public static final String SESSION_ATTRIBUTE = "journey.session_id";

    private static final Pattern BAGGAGE = Pattern.compile("(?:^|[,;\\s])" + Pattern.quote(SESSION_ATTRIBUTE) + "=([^,;\\s]+)");
    private static final Pattern VALID = Pattern.compile("^[A-Za-z0-9-]{8,64}$"); // same rule as ingest

    private final Tracer tracer;

    SessionFilter(Tracer tracer) {
        this.tracer = tracer;
    }

    /** The Journey session id for the request, or null when the call did not come through the instrumented browser. */
    public static String sessionOf(HttpServletRequest request) {
        String id = request.getHeader("X-Journey-Session");
        if (id == null) {
            String baggage = request.getHeader("baggage");
            if (baggage != null) {
                Matcher m = BAGGAGE.matcher(baggage);
                if (m.find()) id = m.group(1);
            }
        }
        return id != null && VALID.matcher(id).matches() ? id : null;
    }

    @Override
    protected boolean shouldNotFilter(HttpServletRequest request) {
        return !request.getRequestURI().startsWith("/api/");
    }

    @Override
    protected void doFilterInternal(HttpServletRequest request, HttpServletResponse response, FilterChain chain)
            throws ServletException, IOException {
        Span span = tracer.currentSpan();
        String session = sessionOf(request);
        if (span != null && session != null) span.tag(SESSION_ATTRIBUTE, session);
        try {
            chain.doFilter(request, response);
        } finally {
            if (span != null) {
                int status = response.getStatus();
                String route = request.getRequestURI(); // fixed paths only, never query strings (they can carry identifiers)
                span.tag("http.method", request.getMethod());
                span.tag("http.route", route);
                span.tag("http.status_code", Integer.toString(status));
                if (status >= 500) span.error(new IllegalStateException("HTTP " + status));
            }
        }
    }
}
