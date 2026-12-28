package com.maple.api;

import org.springframework.boot.SpringApplication;
import org.springframework.boot.autoconfigure.SpringBootApplication;
import org.springframework.boot.context.properties.ConfigurationPropertiesScan;

@SpringBootApplication
@ConfigurationPropertiesScan
public class MapleApiApplication {
    public static void main(String[] args) {
        SpringApplication.run(MapleApiApplication.class, args);
    }
}
