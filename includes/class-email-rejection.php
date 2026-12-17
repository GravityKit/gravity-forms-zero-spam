<?php

if ( ! defined( 'WPINC' ) ) {
	die;
}

/**
 * Email rejection rule evaluation engine.
 *
 * Evaluates email addresses against rejection rules (domain, email, wildcard, regex)
 * and applies the configured action (block, flag, log).
 *
 * @since 1.5.0
 */
class GF_Zero_Spam_Email_Rejection {

	/**
	 * Allowed rule types.
	 *
	 * @since 1.5.0
	 *
	 * @var string[]
	 */
	const ALLOWED_TYPES = [ 'domain', 'email', 'wildcard', 'regex' ];

	/**
	 * Allowed rule actions.
	 *
	 * @since 1.5.0
	 *
	 * @var string[]
	 */
	const ALLOWED_ACTIONS = [ 'block', 'flag', 'log' ];

	/**
	 * Most rule-match notes added to one entry for Email fields in Repeater rows.
	 *
	 * @since 1.10.3
	 *
	 * @var int
	 */
	const MAX_REPEATER_ROW_NOTES = 20;

	/**
	 * Cached global rules for the current request.
	 *
	 * @since 1.5.0
	 *
	 * @var array|null
	 */
	private static $cached_rules = null;

	/**
	 * Whether the block action is supported (requires GF 2.9.15+).
	 *
	 * @since 1.5.0
	 *
	 * @var bool|null
	 */
	private static $block_supported = null;

	/**
	 * Entries flagged for spam by flag-action rules during validation.
	 *
	 * @since 1.5.0
	 *
	 * @var array Keyed by form_id.
	 */
	private static $flagged_entries = [];

	/**
	 * Rule matches to log after submission.
	 *
	 * @since 1.5.0
	 *
	 * @var array Keyed by form_id.
	 */
	private static $log_matches = [];

	/**
	 * Cached per-field rules for the current request.
	 *
	 * @since 1.5.0
	 *
	 * @var array Keyed by "{form_id}_{field_id}".
	 */
	private static $field_rules_cache = [];

	/**
	 * Initializes hooks.
	 *
	 * @since 1.5.0
	 *
	 * @return void
	 */
	public function init() {
		$addon = GF_Zero_Spam_AddOn::get_instance();

		if ( empty( $addon->get_plugin_setting( 'gf_zero_spam_email_rejection_enabled' ) ) ) {
			return;
		}

		// Block action: integrate with GF's native email rejection filter.
		if ( self::is_block_supported() ) {
			add_filter( 'gform_email_field_rejectable_values', [ $this, 'filter_rejectable_values' ], 10, 3 );
			add_filter( 'gform_field_validation', [ $this, 'replace_block_validation_message' ], 20, 4 );
		}

		// Flag + Log actions: evaluate during validation, apply after submission.
		add_filter( 'gform_validation', [ $this, 'evaluate_flag_and_log_rules' ], 20 );
		add_filter( 'gform_entry_is_spam', [ $this, 'flag_matched_entries' ], 10, 3 );
		add_action( 'gform_after_submission', [ $this, 'log_matched_entries' ], 10, 2 );
	}

	/**
	 * Checks if the block action is supported (GF 2.9.15+).
	 *
	 * @since 1.5.0
	 *
	 * @return bool
	 */
	public static function is_block_supported() {
		if ( null === self::$block_supported ) {
			self::$block_supported = class_exists( 'GFForms' ) && version_compare( GFForms::$version, '2.9.15', '>=' );
		}

		return self::$block_supported;
	}

	/**
	 * Resets static state between requests.
	 *
	 * Clears all cached data. Necessary in persistent PHP environments
	 * (e.g., PHP-FPM with keep-alive, unit tests) where static properties
	 * survive across requests.
	 *
	 * @since 1.5.0
	 *
	 * @return void
	 */
	public static function reset() {
		self::$cached_rules      = null;
		self::$block_supported   = null;
		self::$flagged_entries   = [];
		self::$log_matches       = [];
		self::$field_rules_cache = [];
	}

	/**
	 * Gets the global rejection rules.
	 *
	 * @since 1.5.0
	 *
	 * @return array
	 */
	public static function get_global_rules() {
		if ( null !== self::$cached_rules ) {
			return self::$cached_rules;
		}

		$addon = GF_Zero_Spam_AddOn::get_instance();
		$rules = $addon->get_plugin_setting( 'gf_zero_spam_email_rules' );

		if ( ! is_array( $rules ) ) {
			$rules = [];
		}

		self::$cached_rules = $rules;

		return $rules;
	}

	/**
	 * Gets the merged ruleset for a specific email field.
	 *
	 * @since 1.5.0
	 *
	 * @param GF_Field_Email|GF_Field $field The email field.
	 * @param array                   $form  The form object.
	 *
	 * @return array Merged array of rules.
	 */
	public static function get_rules_for_field( $field, $form ) {
		$cache_key = rgar( $form, 'id' ) . '_' . $field->id;

		if ( isset( self::$field_rules_cache[ $cache_key ] ) ) {
			return self::$field_rules_cache[ $cache_key ];
		}

		$global_rules   = self::get_global_rules();
		$field_settings = isset( $field->emailRejection ) ? $field->emailRejection : [];

		if ( empty( $field_settings['enabled'] ) ) {
			$rules = $global_rules;
		} elseif ( rgar( $field_settings, 'mode' ) === 'replace' ) {
			$rules = isset( $field_settings['rules'] ) ? $field_settings['rules'] : [];
		} else {
			// inherit_add: merge global + field rules.
			$field_rules = isset( $field_settings['rules'] ) ? $field_settings['rules'] : [];
			$rules       = array_merge( $global_rules, $field_rules );
		}

		/**
		 * Modifies the email rejection rules before evaluation.
		 *
		 * @since 1.5.0
		 *
		 * @param array                   $rules The merged rules array.
		 * @param GF_Field_Email|GF_Field $field The email field.
		 * @param array                   $form  The form object.
		 */
		$rules = apply_filters( 'gf_zero_spam_email_rules', $rules, $field, $form );

		self::$field_rules_cache[ $cache_key ] = $rules;

		return $rules;
	}

	/**
	 * Evaluates an email against a set of rules.
	 *
	 * Returns the first matching rule, or null if no match.
	 *
	 * @since 1.5.0
	 *
	 * @param string $email The email address to check.
	 * @param array  $rules The rules to evaluate.
	 *
	 * @return array|null The matched rule, or null.
	 */
	public static function evaluate( $email, $rules ) {
		$email = strtolower( trim( $email ) );

		if ( empty( $email ) || empty( $rules ) ) {
			return null;
		}

		foreach ( $rules as $rule ) {
			// Skip disabled rules (global rules have an 'enabled' key).
			if ( isset( $rule['enabled'] ) && ! $rule['enabled'] ) {
				continue;
			}

			$type  = rgar( $rule, 'type' );
			$value = trim( rgar( $rule, 'value', '' ) );

			// Regex patterns keep their case: lowercasing flips character classes
			// like \D into \d. match_regex() already matches case-insensitively.
			if ( 'regex' !== $type ) {
				$value = strtolower( $value );
			}

			if ( empty( $value ) ) {
				continue;
			}

			$matched = false;

			switch ( $type ) {
				case 'domain':
					$matched = self::match_domain( $email, $value );
					break;
				case 'email':
					$matched = self::match_email( $email, $value );
					break;
				case 'wildcard':
					$matched = self::match_wildcard( $email, $value );
					break;
				case 'regex':
					$matched = self::match_regex( $email, $value );
					break;
			}

			if ( $matched ) {
				/**
				 * Fires when an email matches a rejection rule.
				 *
				 * @since 1.5.0
				 *
				 * @param array  $rule  The matched rule.
				 * @param string $email The email that matched.
				 */
				do_action( 'gf_zero_spam_email_rule_match', $rule, $email );

				return $rule;
			}
		}

		return null;
	}

	/**
	 * Matches email by domain (exact match on domain part).
	 *
	 * @since 1.5.0
	 *
	 * @param string $email The email to check.
	 * @param string $value The domain to match against.
	 *
	 * @return bool
	 */
	public static function match_domain( $email, $value ) {
		$parts = explode( '@', $email );

		if ( count( $parts ) !== 2 ) {
			return false;
		}

		return $parts[1] === $value;
	}

	/**
	 * Matches email by exact address (case-insensitive).
	 *
	 * @since 1.5.0
	 *
	 * @param string $email The email to check.
	 * @param string $value The email to match against.
	 *
	 * @return bool
	 */
	public static function match_email( $email, $value ) {
		return $email === $value;
	}

	/**
	 * Matches email against a wildcard pattern.
	 *
	 * Supports: *.example.com, *@example.com, prefix*@example.com
	 *
	 * @since 1.5.0
	 *
	 * @param string $email   The email to check.
	 * @param string $pattern The wildcard pattern.
	 *
	 * @return bool
	 */
	public static function match_wildcard( $email, $pattern ) {
		// Convert wildcard to regex: escape dots, replace * with .*.
		$regex = '/^' . str_replace(
			[ '\*', '\.' ],
			[ '.*', '\.' ],
			preg_quote( $pattern, '/' )
		) . '$/i';

		return (bool) @preg_match( $regex, $email );
	}

	/**
	 * Wraps a user-supplied regex pattern with delimiters and flags.
	 *
	 * @since 1.5.0
	 *
	 * @param string $pattern The regex pattern (without delimiters).
	 *
	 * @return string The delimited regex.
	 */
	private static function wrap_regex( $pattern ) {
		return '/' . str_replace( '/', '\/', $pattern ) . '/i';
	}

	/**
	 * Matches email against a regex pattern.
	 *
	 * @since 1.5.0
	 *
	 * @param string $email   The email to check.
	 * @param string $pattern The regex pattern (without delimiters).
	 *
	 * @return bool
	 */
	public static function match_regex( $email, $pattern ) {
		$regex = self::wrap_regex( $pattern );

		$old_limit = ini_get( 'pcre.backtrack_limit' );
		ini_set( 'pcre.backtrack_limit', '10000' ); // phpcs:ignore WordPress.PHP.IniSet.Risky -- Temporarily limits backtracking to prevent ReDoS.

		$result = @preg_match( $regex, $email );

		ini_set( 'pcre.backtrack_limit', (string) $old_limit ); // phpcs:ignore WordPress.PHP.IniSet.Risky -- Restores original backtrack limit.

		return (bool) $result;
	}

	/**
	 * Validates a regex pattern is syntactically correct.
	 *
	 * @since 1.5.0
	 *
	 * @param string $pattern The regex pattern to validate.
	 *
	 * @return bool True if valid.
	 */
	public static function validate_regex( $pattern ) {
		return @preg_match( self::wrap_regex( $pattern ), '' ) !== false;
	}

	/**
	 * Filters GF's rejectable values for email fields (Block action).
	 *
	 * @since 1.5.0
	 *
	 * @see https://docs.gravityforms.com/gform_email_field_rejectable_values/
	 *
	 * @param array          $rejectable_values Existing rejectable values.
	 * @param string         $email             The submitted email.
	 * @param GF_Field_Email $field             The email field.
	 *
	 * @return array
	 */
	public function filter_rejectable_values( $rejectable_values, $email, $field ) {
		// GF passes an array for email fields with confirmation enabled.
		$email = is_array( $email ) ? $email[0] : $email;
		$form  = GFAPI::get_form( $field->formId );
		$rules = self::get_rules_for_field( $field, $form );

		$block_rules = array_filter(
            $rules,
            function ( $rule ) {
				return rgar( $rule, 'action' ) === 'block';
			}
        );

		if ( ! empty( $block_rules ) && self::evaluate( $email, $block_rules ) ) {
			$rejectable_values[] = $email;
		}

		return $rejectable_values;
	}

	/**
	 * Replaces GF's default rejection message with our custom validation message.
	 *
	 * GF's email rejection sets its own generic message. This filter runs after
	 * field validation to substitute our per-field or global custom message when
	 * the rejection was triggered by one of our block rules.
	 *
	 * @since 1.5.0
	 *
	 * @param array    $result The validation result array with 'is_valid' and 'message'.
	 * @param mixed    $value  The submitted field value.
	 * @param array    $form   The form object.
	 * @param GF_Field $field  The field object.
	 *
	 * @return array
	 */
	public function replace_block_validation_message( $result, $value, $form, $field ) {
		if ( 'email' !== $field->type || $result['is_valid'] ) {
			return $result;
		}

		$email = is_array( $value ) ? $value[0] : $value;

		if ( empty( $email ) ) {
			return $result;
		}

		$rules       = self::get_rules_for_field( $field, $form );
		$block_rules = array_filter(
            $rules,
            function ( $rule ) {
				return rgar( $rule, 'action' ) === 'block';
			}
        );

		if ( empty( $block_rules ) ) {
			return $result;
		}

		$matched = self::evaluate( $email, $block_rules );

		if ( $matched ) {
			$result['message'] = self::get_validation_message( $field );
		}

		return $result;
	}

	/**
	 * Evaluates flag and log rules during form validation.
	 *
	 * @since 1.5.0
	 *
	 * @param array $validation_result The validation result array.
	 *
	 * @return array
	 */
	public function evaluate_flag_and_log_rules( $validation_result ) {
		$form = $validation_result['form'];

		$this->evaluate_flag_and_log_rules_for_fields( $form['fields'], $form );

		return $validation_result;
	}

	/**
	 * Evaluates flag and log rules for the Email fields in a list of fields, including every row of a Repeater.
	 *
	 * @since 1.10.3
	 *
	 * @param GF_Field[] $fields    The fields to check.
	 * @param array      $form      The form object.
	 * @param int[]      $repeaters IDs of the Repeaters holding these fields, outermost first.
	 *
	 * @return void
	 */
	private function evaluate_flag_and_log_rules_for_fields( $fields, $form, $repeaters = [] ) {
		foreach ( $fields as $field ) {
			$is_repeater = $field instanceof GF_Field_Repeater;

			if ( ! $is_repeater && 'email' !== $field->type ) {
				continue;
			}

			// Gravity Forms neither validates nor saves a field hidden by conditional logic, and a hidden Repeater keeps its posted rows.
			if ( GFFormsModel::is_field_hidden( $form, $field, [] ) ) {
				continue;
			}

			if ( $is_repeater ) {
				$this->evaluate_flag_and_log_rules_for_fields( (array) $field->fields, $form, array_merge( $repeaters, [ (int) $field->id ] ) );

				continue;
			}

			// A field set to copy another field's value is saved from that field, as Gravity Forms does outside a Repeater.
			$input_id = $field->id;

			if ( ! $repeaters && $field->enableCopyValuesOption && rgpost( 'input_' . $field->id . '_copy_values_activated' ) ) {
				$input_id = $field->copyValuesOptionField;
			}

			// A field inside a Repeater posts one value per row, nested once per Repeater level.
			$posted_emails = self::get_posted_emails( rgpost( 'input_' . $input_id ), count( $repeaters ) );

			if ( empty( $posted_emails ) ) {
				continue;
			}

			$rules = self::get_rules_for_field( $field, $form );

			// Only evaluate flag and log rules here (block handled by GF filter).
			$flag_log_rules = array_filter(
                $rules,
                function ( $rule ) {
					return in_array( rgar( $rule, 'action' ), [ 'flag', 'log' ], true );
				}
            );

			foreach ( $posted_emails as $posted ) {
				$matched = self::evaluate( $posted['email'], $flag_log_rules );

				if ( ! $matched ) {
					continue;
				}

				$rows = [];

				foreach ( $posted['rows'] as $level => $row ) {
					$rows[] = [
						'repeater' => $repeaters[ $level ],
						'row'      => $row,
					];
				}

				$match_info = [
					'rule'  => $matched,
					'email' => $posted['email'],
					'field' => $field->id,
					'rows'  => $rows,
				];

				if ( rgar( $matched, 'action' ) === 'flag' ) {
					self::$flagged_entries[ $form['id'] ][] = $match_info;
				}

				if ( rgar( $matched, 'action' ) === 'log' ) {
					self::$log_matches[ $form['id'] ][] = $match_info;
				}
			}
		}
	}

	/**
	 * Returns the email addresses in a posted field value, with the row numbers they were entered in.
	 *
	 * @since 1.10.3
	 *
	 * @param mixed $value The posted value.
	 * @param int   $depth How many Repeaters the field is inside.
	 * @param int[] $rows  Row numbers (starting at 1) already walked, outermost first.
	 *
	 * @return array[] Each item has 'email' (string) and 'rows' (int[]).
	 */
	private static function get_posted_emails( $value, $depth, $rows = [] ) {
		if ( 0 === $depth ) {
			if ( ! is_string( $value ) || '' === trim( $value ) ) {
				return [];
			}

			return [
				[
					'email' => $value,
					'rows'  => $rows,
				],
			];
		}

		if ( ! is_array( $value ) ) {
			return [];
		}

		$emails = [];
		$row    = 0;

		foreach ( $value as $key => $row_value ) {
			// Gravity Forms saves a row only when its key starts with a digit.
			if ( ! preg_match( '/^\d/', (string) $key ) ) {
				continue;
			}

			++$row;

			$emails = array_merge( $emails, self::get_posted_emails( $row_value, $depth - 1, array_merge( $rows, [ $row ] ) ) );
		}

		return $emails;
	}

	/**
	 * Describes where a matched email was entered, for the entry note.
	 *
	 * @since 1.10.3
	 *
	 * @param array $match_info The match info from evaluate_flag_and_log_rules_for_fields().
	 *
	 * @return string Such as "field #3", or "field #5 in row 2 of Repeater field #4".
	 */
	private static function get_match_location( $match_info ) {
		$location = strtr(
			/* translators: placeholders in [brackets] are replaced and must not be translated. */
			__( 'field #[field_id]', 'gravity-forms-zero-spam' ),
			[ '[field_id]' => (int) $match_info['field'] ]
		);

		// The closest Repeater comes first: "field #7 in row 1 of Repeater field #6 in row 2 of Repeater field #5".
		foreach ( array_reverse( (array) rgar( $match_info, 'rows' ) ) as $row ) {
			$location = strtr(
				/* translators: placeholders in [brackets] are replaced and must not be translated. [field] is a field such as "field #5". */
				__( '[field] in row [row] of Repeater field #[repeater_id]', 'gravity-forms-zero-spam' ),
				[
					'[field]'       => $location,
					'[row]'         => (int) $row['row'],
					'[repeater_id]' => (int) $row['repeater'],
				]
			);
		}

		return $location;
	}

	/**
	 * Marks entry as spam if flag rule matched.
	 *
	 * @since 1.5.0
	 *
	 * @param bool  $is_spam Whether the entry is spam.
	 * @param array $form    The form object.
	 * @param array $entry   The entry object.
	 *
	 * @return bool
	 */
	public function flag_matched_entries( $is_spam, $form, $entry ) {
		if ( ! empty( self::$flagged_entries[ $form['id'] ] ) ) {
			if ( method_exists( 'GF_Zero_Spam', 'record_non_token_spam_source' ) ) {
				GF_Zero_Spam::record_non_token_spam_source( (int) rgar( $form, 'id' ), 'email_rejection' );
			}

			return true;
		}

		return $is_spam;
	}

	/**
	 * Adds entry note for log-action matches.
	 *
	 * @since 1.5.0
	 *
	 * @param array $entry The entry object.
	 * @param array $form  The form object.
	 *
	 * @return void
	 */
	public function log_matched_entries( $entry, $form ) {
		if ( ! method_exists( 'GFAPI', 'add_note' ) ) {
			return;
		}

		$log_matches  = self::$log_matches[ $form['id'] ] ?? [];
		$flag_matches = self::$flagged_entries[ $form['id'] ] ?? [];

		// Flag matches get the Repeater row notes first, so the note that says why the entry is spam is never the one left out.
		$flag_row_matches = array_filter(
			$flag_matches,
			static function ( $match_info ) {
				return ! empty( $match_info['rows'] );
			}
		);
		$flag_row_notes   = min( self::MAX_REPEATER_ROW_NOTES, count( $flag_row_matches ) );

		$skipped  = self::add_match_notes( $entry['id'], $log_matches, 'info', self::MAX_REPEATER_ROW_NOTES - $flag_row_notes );
		$skipped += self::add_match_notes( $entry['id'], $flag_matches, 'warning', $flag_row_notes );

		if ( ! $skipped ) {
			return;
		}

		$note = strtr(
			/* translators: placeholders in [brackets] are replaced and must not be translated. */
			_n(
				'Email Rejection Rules matched [count] more email address in Repeater rows. Only the first [limit] matches in Repeater rows get their own note.',
				'Email Rejection Rules matched [count] more email addresses in Repeater rows. Only the first [limit] matches in Repeater rows get their own note.',
				$skipped,
				'gravity-forms-zero-spam'
			),
			[
				'[count]' => $skipped,
				'[limit]' => self::MAX_REPEATER_ROW_NOTES,
			]
		);

		GFAPI::add_note( $entry['id'], 0, 'Zero Spam', $note, 'gf-zero-spam', 'info' );
	}

	/**
	 * Adds one entry note per rule match, up to a limit for matches in Repeater rows.
	 *
	 * @since 1.10.3
	 *
	 * @param int     $entry_id       The entry ID.
	 * @param array[] $matches        Match info from evaluate_flag_and_log_rules_for_fields().
	 * @param string  $sub_type       The note sub-type: 'info' for log rules, 'warning' for flag rules.
	 * @param int     $row_notes_left How many notes may still be added for matches in Repeater rows.
	 *
	 * @return int How many Repeater row matches got no note.
	 */
	private static function add_match_notes( $entry_id, $matches, $sub_type, $row_notes_left ) {
		$skipped = 0;

		foreach ( $matches as $match ) {
			$is_row_match = ! empty( $match['rows'] );

			if ( $is_row_match && $row_notes_left < 1 ) {
				++$skipped;

				continue;
			}

			if ( $is_row_match ) {
				--$row_notes_left;
			}

			GFAPI::add_note( $entry_id, 0, 'Zero Spam', self::get_match_note( $match ), 'gf-zero-spam', $sub_type );
		}

		return $skipped;
	}

	/**
	 * Returns the entry note text for a rule match.
	 *
	 * @since 1.10.3
	 *
	 * @param array $match_info Match info from evaluate_flag_and_log_rules_for_fields().
	 *
	 * @return string
	 */
	private static function get_match_note( $match_info ) {
		// Notes print as HTML through nl2br(), and the email is whatever the visitor posted, so each value is quoted as text on one line.
		// esc_html() would store quotes as entities and skip values that are already encoded.
		$replacements = array_map(
			static function ( $value ) {
				return htmlspecialchars( preg_replace( '/[\r\n\t ]+/', ' ', $value ), ENT_NOQUOTES | ENT_SUBSTITUTE, 'UTF-8' );
			},
			[
				'[type]'   => (string) rgar( $match_info['rule'], 'type' ),
				'[value]'  => (string) rgar( $match_info['rule'], 'value' ),
				'[action]' => (string) rgar( $match_info['rule'], 'action' ),
				'[email]'  => (string) $match_info['email'],
				'[field]'  => self::get_match_location( $match_info ),
			]
		);

		if ( rgar( $match_info['rule'], 'action' ) === 'flag' ) {
			return strtr(
				/* translators: placeholders in [brackets] are replaced and must not be translated. [field] is a field such as "field #5" or "field #5 in row 2 of Repeater field #4". */
				__( 'Email Rejection Rule matched: [type] "[value]" — entry flagged as spam for email "[email]" on [field].', 'gravity-forms-zero-spam' ),
				$replacements
			);
		}

		return strtr(
			/* translators: placeholders in [brackets] are replaced and must not be translated. [field] is a field such as "field #5" or "field #5 in row 2 of Repeater field #4". */
			__( 'Email Rejection Rule matched: [type] "[value]" ([action] action) for email "[email]" on [field].', 'gravity-forms-zero-spam' ),
			$replacements
		);
	}

	/**
	 * Gets the validation message for a rejected email.
	 *
	 * Checks per-field message first, falls back to global default.
	 *
	 * Both messages are author-supplied and Gravity Forms renders the validation
	 * message as raw HTML, so they are run through wp_kses_post() here — the one
	 * point where they reach output. Field messages live in a custom field
	 * property that Gravity Forms does not sanitize on save.
	 *
	 * @since 1.5.0
	 *
	 * @param GF_Field_Email|GF_Field $field The email field.
	 *
	 * @return string
	 */
	public static function get_validation_message( $field ) {
		$field_settings = isset( $field->emailRejection ) ? $field->emailRejection : [];
		$field_message  = rgar( $field_settings, 'message', '' );

		if ( ! empty( $field_message ) ) {
			return wp_kses_post( $field_message );
		}

		$addon          = GF_Zero_Spam_AddOn::get_instance();
		$global_message = $addon->get_plugin_setting( 'gf_zero_spam_email_rejection_message' );

		if ( ! empty( $global_message ) ) {
			return wp_kses_post( $global_message );
		}

		return self::get_default_validation_message();
	}

	/**
	 * Returns the default translated validation message.
	 *
	 * @since 1.5.0
	 *
	 * @return string
	 */
	public static function get_default_validation_message() {
		return __( 'The email address you entered is not allowed. Please use a different email address.', 'gravity-forms-zero-spam' );
	}
}
