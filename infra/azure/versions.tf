terraform {
  # 1.11 brought write-only arguments, which keep every password out of the state file.
  required_version = ">= 1.11"

  required_providers {
    azurerm = {
      source  = "hashicorp/azurerm"
      version = "~> 5.16"
    }
    random = {
      source  = "hashicorp/random"
      version = "~> 3.9"
    }
  }
}

# Delete this block if you call the module from your own configuration, which has its own.
# Set the subscription with ARM_SUBSCRIPTION_ID.
provider "azurerm" {
  storage_use_azuread = true
  features {}
}
