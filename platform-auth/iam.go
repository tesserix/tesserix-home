package auth

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"regexp"
	"strings"
)

// IAM caller identity for platform-api behind an IAM-only Lambda function URL.
//
// SECURITY: the request-context header is trusted ONLY while all of these hold:
//
//	(a) the function URL's auth type is AWS_IAM (Lambda verifies the SigV4
//	    signature before invoking) and the Lambda Web Adapter builds the header
//	    from the invoke event;
//	(b) every lambda:InvokeFunction permission on this function is conditioned
//	    on lambda:InvokedViaFunctionUrl = true. A URL caller needs both
//	    lambda:InvokeFunctionUrl and lambda:InvokeFunction, so a principal with an
//	    unconditioned InvokeFunction can call the Invoke API directly with a
//	    hand-made function-URL event claiming ANY authorizer.iam.userArn, which
//	    the adapter turns into this header;
//	(c) the function has no other event source or resource-policy grant.
//
// platform-api must also never be exposed through a non-IAM front: a client
// could then forge the header and become any configured role.

// RequestContextHeader is set by the Lambda Web Adapter to the invoke event's
// requestContext, as JSON.
const RequestContextHeader = "x-amzn-request-context"

// DefaultOperatorTokenHeader is where the console forwards the staff token.
const DefaultOperatorTokenHeader = "x-operator-token"

// IAM principal kinds, as spelled in IAM_PRINCIPALS.
const (
	IAMKindService       = "service"
	IAMKindOperatorProxy = "operator-proxy"
)

// roleARN is a full IAM role ARN without a path. Paths are refused because an
// assumed-role ARN omits them, so a pathed key could never match a caller.
var roleARN = regexp.MustCompile(`^arn:(aws|aws-cn|aws-us-gov):iam::(\d{12}):role/([\w+=,.@-]+)$`)

// assumedRoleARN is what authorizer.iam.userArn looks like for a role session.
var assumedRoleARN = regexp.MustCompile(`^arn:(aws|aws-cn|aws-us-gov):sts::(\d{12}):assumed-role/([\w+=,.@-]+)/[^/]+$`)

type iamEntry struct {
	kind    string
	caps    []Capability
	product string
}

// IAMRegistry maps full IAM role ARNs to what the role may be.
type IAMRegistry struct {
	// OperatorTokenHeader carries the operator's Cognito access token on an
	// operator-proxy call (OPERATOR_TOKEN_HEADER).
	OperatorTokenHeader string

	byRole   map[string]iamEntry
	accounts map[string]struct{}
}

type iamRaw struct {
	Kind         string    `json:"kind"`
	Capabilities *[]string `json:"capabilities"`
	Product      string    `json:"product"`
}

// ParseIAMPrincipals validates IAM_PRINCIPALS: a JSON object keyed by role ARN.
// Every problem is a startup error naming the offender.
func ParseIAMPrincipals(raw string, productKnown func(string) bool) (*IAMRegistry, error) {
	entries, err := decodeIAMPrincipals(raw)
	if err != nil {
		return nil, fmt.Errorf("IAM_PRINCIPALS is not valid: %w", err)
	}
	if len(entries) == 0 {
		return nil, errors.New("IAM_PRINCIPALS has no principals; unset it to use bearer auth")
	}

	r := &IAMRegistry{OperatorTokenHeader: DefaultOperatorTokenHeader, byRole: map[string]iamEntry{}, accounts: map[string]struct{}{}}
	for key, e := range entries {
		m := roleARN.FindStringSubmatch(key)
		if m == nil {
			return nil, fmt.Errorf("IAM_PRINCIPALS key %q is not a role ARN (arn:<aws|aws-cn|aws-us-gov>:iam::<account>:role/<name>, no path)", key)
		}
		entry := iamEntry{kind: e.Kind, product: e.Product}
		switch e.Kind {
		case IAMKindOperatorProxy:
			// Capabilities come only from the forwarded Cognito token; letting
			// config grant any would let an infrastructure edit mint an operator.
			if e.Capabilities != nil {
				return nil, fmt.Errorf("IAM_PRINCIPALS %q: operator-proxy must not set capabilities (they come from the operator's token)", key)
			}
			if e.Product != "" {
				return nil, fmt.Errorf("IAM_PRINCIPALS %q: operator-proxy must not set product", key)
			}
		case IAMKindService:
			if e.Capabilities == nil || len(*e.Capabilities) == 0 {
				return nil, fmt.Errorf("IAM_PRINCIPALS %q: a service needs a non-empty capabilities list", key)
			}
			for _, c := range *e.Capabilities {
				if !known(Capability(c)) {
					return nil, fmt.Errorf("IAM_PRINCIPALS %q: unknown capability %q", key, c)
				}
				entry.caps = append(entry.caps, Capability(c))
			}
			if e.Product != "" && !productKnown(e.Product) {
				return nil, fmt.Errorf("IAM_PRINCIPALS %q: product %q is not declared in PRODUCT_SCOPE_PRODUCTS", key, e.Product)
			}
		default:
			return nil, fmt.Errorf("IAM_PRINCIPALS %q: unknown kind %q (want %s or %s)", key, e.Kind, IAMKindService, IAMKindOperatorProxy)
		}
		r.byRole[key] = entry
		r.accounts[m[2]] = struct{}{}
	}
	return r, nil
}

// ProductSubjects lists subject -> product for service roles with a product,
// to be merged into the productscope registry so scoping works as it does for
// machine tokens.
func (r *IAMRegistry) ProductSubjects() map[string]string {
	out := map[string]string{}
	for arn, e := range r.byRole {
		if e.product != "" {
			out[iamSubject(arn)] = e.product
		}
	}
	return out
}

func (r *IAMRegistry) needsCognito() bool {
	for _, e := range r.byRole {
		if e.kind == IAMKindOperatorProxy {
			return true
		}
	}
	return false
}

func iamSubject(roleARN string) string { return "iam:" + roleARN }

// resolve maps the request-context JSON to a configured role. The account must
// be one of the configured accounts, must match the ARN's, and the role ARN is
// rebuilt from the assumed-role ARN so a same-named role elsewhere cannot match.
func (r *IAMRegistry) resolve(requestContext string) (string, iamEntry, error) {
	var rc struct {
		Authorizer struct {
			IAM struct {
				AccountID string `json:"accountId"`
				UserArn   string `json:"userArn"`
			} `json:"iam"`
		} `json:"authorizer"`
	}
	if err := json.NewDecoder(bytes.NewReader([]byte(requestContext))).Decode(&rc); err != nil {
		return "", iamEntry{}, fmt.Errorf("%w: unreadable request context", ErrInvalid)
	}
	iam := rc.Authorizer.IAM
	m := assumedRoleARN.FindStringSubmatch(iam.UserArn)
	if m == nil {
		return "", iamEntry{}, fmt.Errorf("%w: caller is not an assumed role", ErrInvalid)
	}
	if _, ok := r.accounts[iam.AccountID]; !ok || iam.AccountID != m[2] {
		return "", iamEntry{}, fmt.Errorf("%w: account %q not allowed", ErrInvalid, iam.AccountID)
	}
	// The partition is carried over, so it must equal the configured role's.
	arn := "arn:" + m[1] + ":iam::" + m[2] + ":role/" + m[3]
	e, ok := r.byRole[arn]
	if !ok {
		return "", iamEntry{}, fmt.Errorf("%w: role %s not configured", ErrInvalid, arn)
	}
	return arn, e, nil
}

// SetIAM switches the verifier to IAM caller identity. Refuses an
// operator-proxy configuration the verifier cannot honour.
func (v *Verifier) SetIAM(r *IAMRegistry) error {
	if r != nil && r.needsCognito() && v.cognito == nil {
		return errors.New("IAM_PRINCIPALS has an operator-proxy but Cognito is not configured (COGNITO_ISSUER, COGNITO_CONSOLE_CLIENT_ID)")
	}
	v.iam = r
	return nil
}

// IAM returns the registry, nil when IAM caller identity is off.
func (v *Verifier) IAM() *IAMRegistry { return v.iam }

// VerifyIAM identifies the caller from the request-context header and, for an
// operator-proxy, the forwarded Cognito access token. Never returns a default
// principal: every failure is an error.
func (v *Verifier) VerifyIAM(ctx context.Context, requestContext, operatorToken string) (*Principal, error) {
	if v.iam == nil {
		return nil, fmt.Errorf("%w: IAM caller identity is not enabled", ErrInvalid)
	}
	arn, e, err := v.iam.resolve(requestContext)
	if err != nil {
		return nil, err
	}
	if e.kind == IAMKindService {
		return &Principal{Subject: iamSubject(arn), Capabilities: e.caps, Kind: KindService}, nil
	}
	operatorToken = strings.TrimSpace(operatorToken)
	if operatorToken == "" || strings.Count(operatorToken, ".") != 2 {
		return nil, fmt.Errorf("%w: operator token missing", ErrInvalid)
	}
	// Only the Cognito pool: a Zitadel or any other issuer is not an operator
	// proxy's to forward.
	if v.cognito == nil || unverifiedIssuer(operatorToken) != v.cognito.issuer {
		return nil, fmt.Errorf("%w: operator token issuer not accepted", ErrInvalid)
	}
	p, err := v.verifyCognito(ctx, operatorToken)
	if err != nil {
		return nil, err
	}
	p.OperatorToken = operatorToken
	return p, nil
}

// decodeIAMPrincipals reads one JSON object, refusing duplicate keys, unknown
// fields and anything after the object.
func decodeIAMPrincipals(raw string) (map[string]iamRaw, error) {
	dec := json.NewDecoder(strings.NewReader(raw))
	dec.DisallowUnknownFields()
	if t, err := dec.Token(); err != nil || t != json.Delim('{') {
		return nil, errors.New("want a JSON object keyed by role ARN")
	}
	out := map[string]iamRaw{}
	for dec.More() {
		t, err := dec.Token()
		if err != nil {
			return nil, err
		}
		key := t.(string) // object keys are always strings
		if _, dup := out[key]; dup {
			return nil, fmt.Errorf("duplicate key %q", key)
		}
		var e iamRaw
		if err := dec.Decode(&e); err != nil {
			return nil, fmt.Errorf("%q: %w", key, err)
		}
		out[key] = e
	}
	if _, err := dec.Token(); err != nil { // closing brace
		return nil, err
	}
	if _, err := dec.Token(); err != io.EOF {
		return nil, errors.New("unexpected data after the JSON object")
	}
	return out, nil
}
