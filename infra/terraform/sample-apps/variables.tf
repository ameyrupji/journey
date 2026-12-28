variable "environment" {
  type    = string
  default = "local"
}

variable "region" {
  type    = string
  default = "us-east-1"
}

variable "use_emulator" {
  type    = bool
  default = false
}

# Where the three Spring Boot services of Maple Market (sample-apps/maple-api) answer. In production they run on EKS behind a
# load balancer; locally they run on the host, which the emulator reaches as host.docker.internal.
variable "backend_host" {
  type = string
}

variable "backend_protocol_policy" {
  type    = string
  default = "https-only"
}

# Ports for a backend that is not on 80/443 (local only). Leave null for a load balancer.
variable "catalog_port" {
  type    = number
  default = null
}

variable "checkout_port" {
  type    = number
  default = null
}

variable "auth_port" {
  type    = number
  default = null
}
