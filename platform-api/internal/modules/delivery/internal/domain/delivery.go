// Package domain holds what the delivery module returns.
package domain

import "encoding/json"

// Page is one of mark8ly's lists, passed through as the product wrote it.
//
// Rows stay raw on purpose: this surface adds nothing to them, and typing
// mark8ly's columns here would be a second copy free to drift from the
// contract. Recipient addresses are in them, which is why nothing in this
// module decodes, logs or echoes a row.
type Page struct {
	Items      json.RawMessage `json:"items"`
	Pagination json.RawMessage `json:"pagination"`
}
