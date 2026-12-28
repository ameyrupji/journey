# The apps account on its own emulator (port 9298). The backend services run on the host (scripts/up.sh); the emulator container reaches
# them as host.docker.internal, and plain HTTP on their own ports.
environment             = "local"
use_emulator            = true
backend_host            = "host.docker.internal"
backend_protocol_policy = "http-only"
catalog_port            = 5191
checkout_port           = 5192
auth_port               = 5193
