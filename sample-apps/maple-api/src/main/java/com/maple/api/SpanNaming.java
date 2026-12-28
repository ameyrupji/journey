package com.maple.api;

import org.springframework.context.annotation.Bean;
import org.springframework.context.annotation.Configuration;
import org.springframework.http.server.observation.DefaultServerRequestObservationConvention;
import org.springframework.http.server.observation.ServerRequestObservationContext;
import org.springframework.http.server.observation.ServerRequestObservationConvention;

/**
 * Names server spans "POST /api/checkout" (method and path), which is how Journey lists backend calls and how it pairs
 * them with the browser's request. Spring names them "http post /api/checkout" by default, and renames the span when
 * the request ends, so the name has to be set here rather than on the span.
 */
@Configuration(proxyBeanMethods = false)
class SpanNaming {

    @Bean
    ServerRequestObservationConvention journeyServerSpanNames() {
        return new DefaultServerRequestObservationConvention() {
            @Override
            public String getContextualName(ServerRequestObservationContext context) {
                var request = context.getCarrier();
                // Fixed paths only: never the query string, which can carry identifiers.
                return request.getMethod() + " " + request.getRequestURI();
            }
        };
    }
}
