# Adds the CloudFront edge to the emulator, on top of envs/local.tfvars (pass both, this one last), with names of its own
# (journey-localedge-...) so it never clashes with what the local stack uses. The emulator's ALBs have no certificates: plain HTTP to them.
environment                 = "localedge"
enable_edge                 = true
enable_cloudtrail           = false
edge_origin_protocol_policy = "http-only"
