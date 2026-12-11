package config

import (
	"encoding/json"
	"fmt"
	"log"
	"net/http"
	"net/url"
	"os"
	"strings"
	"time"
)

// ssmExtensionURL is the AWS Parameters and Secrets Lambda Extension's local endpoint.
var ssmExtensionURL = "http://localhost:2773/systemsmanager/parameters/get"

// LoadSSMEnv sets environment variables from SSM parameters, read through the
// Parameters and Secrets Lambda Extension (infra/aws). SSM_ENV lists
// NAME=/parameter/path pairs separated by commas; unset everywhere but Lambda,
// so this is a no-op on GKE and locally. A variable already set is left alone.
// An entry written NAME=?/parameter/path is optional: if it cannot be read the
// variable stays unset (for non-security settings; secrets stay required).
// Values are never logged or put in errors. Same contract as
// packages/aws-runtime/src/ssm-env.ts; an empty entry is refused.
func LoadSSMEnv() error {
	spec := strings.TrimSpace(os.Getenv("SSM_ENV"))
	if spec == "" {
		return nil
	}
	client := &http.Client{Timeout: 5 * time.Second}
	for _, pair := range strings.Split(spec, ",") {
		name, target, ok := strings.Cut(strings.TrimSpace(pair), "=")
		path, optional := strings.CutPrefix(target, "?")
		if !ok || name == "" || path == "" {
			return fmt.Errorf("SSM_ENV: malformed entry %q", pair)
		}
		if _, set := os.LookupEnv(name); set {
			continue
		}
		value, err := readParameter(client, name, path)
		if err != nil {
			if optional {
				log.Printf("SSM_ENV: optional %s left unset: %v", name, err)
				continue
			}
			return err
		}
		if err := os.Setenv(name, value); err != nil {
			return err
		}
	}
	return nil
}

func readParameter(client *http.Client, name, path string) (string, error) {
	req, err := http.NewRequest(http.MethodGet, ssmExtensionURL+"?withDecryption=true&name="+url.QueryEscape(path), nil)
	if err != nil {
		return "", err
	}
	req.Header.Set("X-Aws-Parameters-Secrets-Token", os.Getenv("AWS_SESSION_TOKEN"))
	resp, err := client.Do(req)
	if err != nil {
		return "", fmt.Errorf("SSM_ENV: read %s for %s: %w", path, name, err)
	}
	var body struct{ Parameter struct{ Value string } }
	err = json.NewDecoder(resp.Body).Decode(&body)
	resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		return "", fmt.Errorf("SSM_ENV: read %s for %s: status %d", path, name, resp.StatusCode)
	}
	if err != nil {
		return "", fmt.Errorf("SSM_ENV: decode %s for %s: %w", path, name, err)
	}
	if body.Parameter.Value == "" {
		return "", fmt.Errorf("SSM_ENV: %s for %s is empty", path, name)
	}
	return body.Parameter.Value, nil
}
